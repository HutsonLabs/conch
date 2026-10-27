// The notch (src/notchModel.js): the collapsed bar, when the overlay is up,
// and how an ask reads; and an SSH host's sessions matched to its windows
// (agentSessions.js matchRemote), which the notch and the Sessions cards share.
import { test, expect } from "bun:test";
import { askVerb, askWhere, baseName, cardLine, collapsedWidth, countOf, expandedWidth, glyphOf, shouldShow } from "../src/notchModel.js";
import { matchRemote, sessionCards } from "../src/agentSessions.js";

const card = (status, extra = {}) => ({ id: status, name: status, status, host: "Local", hostKey: "", ...extra });

test("the glyph is the most urgent status, an ask first", () => {
  expect(glyphOf([], [])).toBe("idle");
  expect(glyphOf([card("done")], [])).toBe("done");
  expect(glyphOf([card("done"), card("working")], [])).toBe("working");
  expect(glyphOf([card("working"), card("error")], [])).toBe("error");
  expect(glyphOf([card("error"), card("waiting")], [])).toBe("waiting");
  expect(glyphOf([card("idle")], [{ id: "a" }])).toBe("waiting");
});

test("the count is what works or waits, never fewer than the asks", () => {
  expect(countOf([card("working"), card("waiting"), card("done"), card("idle")], [])).toBe(2);
  expect(countOf([], [{ id: "a" }, { id: "b" }])).toBe(2);
});

test("the overlay is up for live sessions, an ask or a hand on it", () => {
  expect(shouldShow([card("idle")], [], false)).toBe(false);
  expect(shouldShow([card("idle")], [], true)).toBe(true);
  expect(shouldShow([], [{ id: "a" }], false)).toBe(true);
  for (const s of ["working", "waiting", "error", "done"]) expect(shouldShow([card(s)], [], false)).toBe(true);
});

test("an ask says what and where", () => {
  expect(askVerb("Bash")).toBe("wants to run");
  expect(askVerb("mcp__github__create_issue")).toBe("wants to use");
  expect(baseName("/w/repo/")).toBe("repo");
  const cards = [card("waiting", { name: "Fix login", host: "build-box", hostKey: "u@b:22", claudeId: "s1" })];
  expect(askWhere({ sessionId: "s1", hostKey: "u@b:22", cwd: "/w/app" }, cards)).toBe("Fix login · build-box");
  expect(askWhere({ sessionId: "s1", hostKey: "", cwd: "/w/app", hostLabel: "This Mac" }, cards)).toBe("app · This Mac");
});

test("a card's line is what it's doing or its status", () => {
  expect(cardLine(card("working", { doing: "running a command" }))).toBe("running a command");
  expect(cardLine(card("working", { detail: "3/5 tests", doing: "x" }))).toBe("3/5 tests");
  expect(cardLine(card("waiting", { ask: { target: "npm test" } }))).toBe("Waiting · npm test");
  expect(cardLine(card("done"))).toBe("Finished");
});

test("the bar fits the notch, with room for the glyph and the count", () => {
  expect(collapsedWidth({ hasNotch: true, notchWidth: 185 })).toBe(265);
  expect(collapsedWidth({ hasNotch: false })).toBe(96);
  expect(expandedWidth({ hasNotch: true, notchWidth: 185 })).toBe(420);
});

test("an SSH host's window is matched to the session the CLI recorded in it", () => {
  const here = { sessionId: "a", tmux: "proj-1:@3.%7", cwd: "/srv/app/sub", repo: "/srv/app", updatedAt: 5 };
  const otherServer = { sessionId: "b", tmux: "0:@3.%0", cwd: "/home/u/else", updatedAt: 9 };
  const otherWindow = { sessionId: "c", tmux: "proj-1:@30.%1", cwd: "/srv/app", updatedAt: 9 };
  const state = { sessions: [otherServer, here, otherWindow], panes: [] };
  expect(matchRemote({ window: "@3", cwd: "/srv/app" }, state)).toBe(here);
  expect(matchRemote({ window: "@4", cwd: "/srv/app" }, state)).toBe(null);
  expect(matchRemote({ window: "@3", cwd: "/srv/app" }, null)).toBe(null);
});

test("cards read each host's own Claude state", () => {
  const conn = { host: "b", user: "u", port: 22 };
  const hosts = [{ conn, sessions: [{ session: "hut_x", window: "@3", project: "app", command: "claude", cwd: "/srv/app", title: "✳ Fix it" }] }];
  const claude = new Map([["u@b", { sessions: [{ sessionId: "s9", tmux: "p:@3.%1", cwd: "/srv/app", status: "busy", workflows: [], shells: [] }], panes: [] }]]);
  const [c] = sessionCards(hosts, new Map(), new Map(), () => "u@b", () => "b", 0, claude);
  expect(c.claudeId).toBe("s9");
  expect(c.status).toBe("working");
});
