// Pins ui/src/mobileProjectModel.js: the iPhone's project screen, Sessions
// (design/iphone/project.html A; design/plans/iphone-redesign.md §3
// "Project", PJ1). The header (the name, the branch capsule with ↑ ↓, the
// server and its health), the segmented control (40pt drawn, 44pt to the
// finger, Q17; the waiting badge on Sessions, the count on Changes), the
// rows (agents first in session order, then the agents no tab here shows,
// then shells; shape, word, last line), the sentence VoiceOver reads per
// row, and the bottom actions (New agent primary, New shell secondary, Q11).
import { test, expect } from "bun:test";
import {
  SEGMENTS, SEG_DRAWN, SEG_HIT, ACTION_H, ROW_MIN,
  resolveSeg, rememberSeg, headerModel, segmentsModel, sessionRows, rowLabel, bottomActions, ago, spokenAgo, lineOf,
} from "../src/mobileProjectModel.js";

const NOW = Date.UTC(2026, 11, 18, 9, 41);
const mins = (m) => NOW / 1000 - m * 60; // a card's `activity`, in seconds

test("the numbers the mockup draws: a 40pt control hit at 44, 54pt actions, rows at least 60", () => {
  expect([SEG_DRAWN, SEG_HIT, ACTION_H, ROW_MIN]).toEqual([40, 44, 54, 60]);
  expect(SEGMENTS.map((s) => [s.id, s.title])).toEqual([["sessions", "Sessions"], ["files", "Files"], ["changes", "Changes"]]);
});

test("the segment: the route's own when it names Files or Changes, else the one this project was last on, else Sessions", () => {
  expect(resolveSeg("files", "changes")).toBe("files");
  expect(resolveSeg("changes", null)).toBe("changes");
  expect(resolveSeg("sessions", "files")).toBe("files"); // a plain open goes back to where you were
  expect(resolveSeg(undefined, "changes")).toBe("changes");
  expect(resolveSeg(undefined, null)).toBe("sessions");
  expect(resolveSeg("nonsense", "nonsense")).toBe("sessions");
});

test("the segment is remembered per project, device-local, without touching the others", () => {
  const a = rememberSeg(null, "termhut", "files");
  expect(a).toEqual({ termhut: "files" });
  const b = rememberSeg(a, "vtparse", "changes");
  expect(b).toEqual({ termhut: "files", vtparse: "changes" });
  expect(a).toEqual({ termhut: "files" }); // a copy
  expect(rememberSeg(b, "termhut", "sessions")).toEqual({ termhut: "sessions", vtparse: "changes" });
  expect(rememberSeg("garbage", "x", "files")).toEqual({ x: "files" });
  expect(rememberSeg({}, "x", "bogus")).toEqual({});
});

test("the header: the name, the branch capsule with ↑ ↓ against its upstream, the server with its health", () => {
  const h = headerModel({
    name: "term.hut", branch: "ios-now", ahead: 2, behind: 1,
    server: "studio", serverState: { state: "connected" },
  });
  expect(h.title).toBe("term.hut");
  expect(h.branch).toEqual({
    name: "ios-now", ab: "↑2 ↓1",
    label: "Branch ios-now, 2 ahead, 1 behind. Branches and worktrees",
  });
  // Connected: the dot and the name; the word is VoiceOver's.
  expect(h.server).toEqual({ name: "studio", glyph: "ok", tone: "done", word: "", label: "Server studio, connected to conch-server" });
});

test("the header without an upstream count, without a branch, and with the server down", () => {
  const even = headerModel({ name: "x", branch: "main", ahead: 0, behind: 0, server: "studio", serverState: { state: "connected" } });
  expect(even.branch).toEqual({ name: "main", ab: "", label: "Branch main. Branches and worktrees" });
  const one = headerModel({ name: "x", branch: "main", ahead: 3, behind: 0, server: "studio" });
  expect(one.branch.ab).toBe("↑3");
  expect(one.branch.label).toBe("Branch main, 3 ahead. Branches and worktrees");
  expect(headerModel({ name: "x", branch: null, server: "studio" }).branch).toBeNull();
  // Down: never colour alone — the shape and the word.
  const down = headerModel({ name: "x", branch: "main", server: "pi", serverState: { state: "disconnected" } });
  expect(down.server).toEqual({ name: "pi", glyph: "error", tone: "error", word: "Disconnected", label: "Server pi, disconnected" });
  const going = headerModel({ name: "x", branch: "main", server: "box", serverState: { state: "connecting" } });
  expect([going.server.glyph, going.server.word]).toEqual(["working", "Connecting"]);
});

test("the segmented control: Sessions carries the waiting badge, Changes the count, Files nothing", () => {
  const segs = segmentsModel({ seg: "sessions", waiting: 1, changes: 6 });
  expect(segs).toEqual([
    { id: "sessions", title: "Sessions", selected: true, badge: { n: 1, kind: "waiting", label: "1 waiting" }, label: "Sessions, 1 waiting" },
    { id: "files", title: "Files", selected: false, badge: null, label: "Files" },
    { id: "changes", title: "Changes", selected: false, badge: { n: 6, kind: "count", label: "6 changes" }, label: "Changes, 6 changes" },
  ]);
  const none = segmentsModel({ seg: "changes", waiting: 0, changes: 1 });
  expect(none.map((s) => [s.selected, s.badge?.label ?? null])).toEqual([[false, null], [false, null], [true, "1 change"]]);
});

// Project A's rows (iphoneWorld.js PROJECT_SESSIONS): three agents and two
// shells. Two agents run in tabs here, one only on the server.
const tabs = [
  { ref: "term:tab1", title: "Claude Code", agent: "claude", state: { title: "✳ Claude Code", running: false },
    card: { status: "waiting", agent: "claude", activity: mins(2), ask: { tool: "Edit", verb: null, target: "Allow edit to mobileNav.js?" }, where: { branch: "ios-now" } } },
  { ref: "term:tab2", title: "zsh", agent: null, state: { title: "cargo watch -x test", running: true, command: "cargo watch -x test" }, cwd: "~/code/term.hut" },
  { ref: "term:tab3", title: "Claude Code", agent: "claude", state: { title: "⠂ Claude Code", running: false },
    card: { status: "working", agent: "claude", activity: mins(0), doing: "Writing project.html", where: { branch: "ios-projects" } } },
  { ref: "term:tab4", title: "zsh", agent: null, state: { title: "zsh", running: false }, cwd: "ui/src" },
];
const cards = [
  { id: "agent|s|codex", status: "done", agent: "codex", detached: true, activity: mins(40), ref: "hutson@studio:0/termhut/agent:codex",
    row: { meta: { lastLine: "Fixed sticky Ctrl; tests pass", branch: "keyrow-dock" } } },
];

test("the rows: agents first in session order, then the agents no tab here shows, then the shells", () => {
  const { agents, shells } = sessionRows({ tabs, cards, nowMs: NOW, branch: "ios-now", session: (r) => `S/${r}` });
  expect(agents.map((r) => [r.name, r.state.word, r.line, r.branch, r.time])).toEqual([
    ["claude", "Waiting on you", "Allow edit to mobileNav.js?", "ios-now", "2m"],
    ["claude", "Working", "Writing project.html", "ios-projects", "now"],
    ["codex", "Done", "Fixed sticky Ctrl; tests pass", "keyrow-dock", "40m"],
  ]);
  // A tab's ref is its session's; a card without a tab keeps its own.
  expect(agents.map((r) => r.ref)).toEqual(["S/term:tab1", "S/term:tab3", "hutson@studio:0/termhut/agent:codex"]);
  // A waiting agent quotes its question; an agent off the project's branch
  // (a worktree) shows the branch glyph.
  expect(agents.map((r) => [r.quote, r.worktree])).toEqual([[true, false], [false, true], [false, true]]);
  expect(agents.map((r) => r.state.glyph)).toEqual(["waiting", "working", "done"]);
  // Shells: a running one gets the ring and its command; an idle one says
  // "At the prompt" and no shape.
  expect(shells.map((r) => [r.name, r.cwd, r.state?.word ?? null, r.state?.glyph ?? null, r.line, r.ref])).toEqual([
    ["zsh", "~/code/term.hut", "Running", "working", "$ cargo watch -x test", "S/term:tab2"],
    ["zsh", "ui/src", "At the prompt", null, null, "S/term:tab4"],
  ]);
});

test("a running shell titled by its command says Shell, with the command on its line", () => {
  const [r] = sessionRows({ tabs: [{ ref: "term:s", title: "cargo watch -x test", state: { title: "cargo watch -x test", running: true } }], nowMs: NOW }).shells;
  expect([r.name, r.line, rowLabel(r)]).toEqual(["Shell", "$ cargo watch -x test", "Shell, running: cargo watch -x test"]);
});

test("a tab's agent without a card reads its title's frame: ✳ waiting, a spinner working, else done", () => {
  const t = (title) => ({ ref: "term:t", title: "Claude Code", agent: "claude", state: { title, running: false } });
  const kinds = sessionRows({ tabs: [t("✳ Claude Code"), t("⠂ Claude Code"), t("Claude Code")], nowMs: NOW }).agents.map((r) => r.state.kind);
  expect(kinds).toEqual(["waiting", "working", "done"]);
  // It works on the project's branch, unless its card says another.
  const [own] = sessionRows({ tabs: [t("✳ Claude Code")], nowMs: NOW, branch: "ios-now" }).agents;
  expect([own.branch, own.worktree]).toEqual(["ios-now", false]);
  // A shell titled by Claude Code (no listing to say so) is an agent too.
  const { agents, shells } = sessionRows({ tabs: [{ ref: "term:x", title: "✳ Claude Code", agent: null, state: { title: "✳ Claude Code" } }], nowMs: NOW });
  expect([agents.length, shells.length, agents[0].name]).toEqual([1, 0, "claude"]);
});

test("a renamed or task-titled agent keeps its title; the product's own title reads as the agent", () => {
  const rows = sessionRows({
    tabs: [
      { ref: "term:a", title: "Claude Code", agent: "claude", state: {} },
      { ref: "term:b", title: "fix the key row", agent: "claude", state: {} },
    ],
    nowMs: NOW,
  }).agents;
  expect(rows.map((r) => r.name)).toEqual(["claude", "fix the key row"]);
});

test("the agents no tab here shows are ordered by what needs you, then the newest", () => {
  const c = (id, status, m) => ({ id, status, agent: "claude", activity: mins(m), row: { meta: { lastLine: id } } });
  const rows = sessionRows({ cards: [c("a", "done", 5), c("b", "waiting", 30), c("c", "working", 1), c("d", "waiting", 2)], nowMs: NOW }).agents;
  expect(rows.map((r) => r.line)).toEqual(["d", "b", "c", "a"]);
});

test("an agent's last line: its card's own, its question, the listing's, what it's doing, the job's detail", () => {
  expect(lineOf({ lastLine: "own", doing: "x" })).toBe("own");
  expect(lineOf({ ask: { tool: "Bash", verb: "run", target: "cargo test" } })).toBe("Bash wants to run cargo test");
  expect(lineOf({ ask: { tool: "Edit", verb: null, target: "Allow edit?" } })).toBe("Allow edit?");
  expect(lineOf({ doing: "Writing project.html" })).toBe("Writing project.html");
  expect(lineOf({ row: { meta: { lastLine: "from the listing" } } })).toBe("from the listing");
  expect(lineOf({ doing: "turn 4", row: { meta: { lastLine: "Reading ui/src/mobileNav.js" } } })).toBe("Reading ui/src/mobileNav.js");
  expect(lineOf({ detail: "a job" })).toBe("a job");
  expect(lineOf({})).toBeNull();
  expect(lineOf(null)).toBeNull();
});

test("relative time, drawn and spoken", () => {
  expect([0, 30, 60, 120, 59 * 60, 3600, 2 * 3600, 26 * 3600].map((s) => ago(NOW - s * 1000, NOW)))
    .toEqual(["now", "now", "1m", "2m", "59m", "1h", "2h", "1d"]);
  expect([0, 60, 120, 3600, 7200, 26 * 3600].map((s) => spokenAgo(NOW - s * 1000, NOW)))
    .toEqual(["just now", "1 minute ago", "2 minutes ago", "1 hour ago", "2 hours ago", "1 day ago"]);
  expect(ago(null, NOW)).toBe("");
  expect(spokenAgo(undefined, NOW)).toBe("");
});

test("one sentence per row for VoiceOver: name, state, the line, when", () => {
  const { agents, shells } = sessionRows({ tabs, cards, nowMs: NOW, branch: "ios-now" });
  expect(agents.map(rowLabel)).toEqual([
    "claude, Waiting on you: Allow edit to mobileNav.js? 2 minutes ago",
    "claude, Working: Writing project.html. Just now",
    "codex, Done: Fixed sticky Ctrl; tests pass. 40 minutes ago",
  ]);
  expect(shells.map(rowLabel)).toEqual([
    "zsh, ~/code/term.hut, running: cargo watch -x test",
    "zsh, ui/src, at the prompt",
  ]);
  // Unknown: no word on screen, "status unknown" to VoiceOver.
  const [u] = sessionRows({ cards: [{ id: "u", status: "warp", agent: "claude" }], nowMs: NOW }).agents;
  expect(rowLabel(u)).toBe("claude, status unknown");
});

test("the waiting count is the agents waiting on you", () => {
  const r = sessionRows({ tabs, cards, nowMs: NOW });
  expect(r.waiting).toBe(1);
  expect(sessionRows({}).waiting).toBe(0);
});

test("the bottom actions: New shell secondary (glass), New agent the one primary, in that order (Q11)", () => {
  expect(bottomActions()).toEqual([
    { id: "shell", title: "New shell", icon: "terminal", primary: false },
    { id: "agent", title: "New agent", icon: "sparkle", primary: true },
  ]);
  expect(bottomActions().filter((a) => a.primary).length).toBe(1);
});
