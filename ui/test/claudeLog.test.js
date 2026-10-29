// claudeLog.js: a Claude Code session log (~/.claude/projects/<slug>/<id>.jsonl)
// read as a transcript, and the full-text search over a project's logs.
//
// The fixtures under support/claude-log/ are written by hand in the shape the
// CLI writes (one JSON record per line; an assistant message streamed as one
// line per content block; tool results as user records; titles, modes and
// snapshots as records of their own) — not copied from anyone's sessions.
import { test, expect } from "bun:test";
import { readFileSync } from "fs";
import {
  isClaudeLog, sessionIdOf, projectSlug, parseClaudeLog, turnText, queryWords, snippetOf, searchLogs, toolLine,
} from "../src/claudeLog.js";

const DIR = new URL("./support/claude-log/-Users-ada-src-orbit/", import.meta.url);
const A_ID = "5f0c8a2e-3b1d-4e6a-9c7f-2d8e1a4b6c90";
const B_ID = "9a1e7b3c-6d2f-4a8b-b5c1-0e9f8d7c6b5a";
const read = (id) => readFileSync(new URL(`${id}.jsonl`, DIR), "utf8");
const A_PATH = `/Users/ada/.claude/projects/-Users-ada-src-orbit/${A_ID}.jsonl`;
const B_PATH = `/Users/ada/.claude/projects/-Users-ada-src-orbit/${B_ID}.jsonl`;

test("a .jsonl under ~/.claude/projects is a session log; nothing else is", () => {
  expect(isClaudeLog(A_PATH)).toBe(true);
  // A subagent's log, filed under its session.
  expect(isClaudeLog(`/Users/ada/.claude/projects/-x/${A_ID}/subagents/agent-1.jsonl`)).toBe(true);
  expect(isClaudeLog("/Users/ada/src/orbit/events.jsonl")).toBe(false);
  expect(isClaudeLog("/Users/ada/.claude/projects/-x/notes.json")).toBe(false);
  expect(isClaudeLog("/Users/ada/.claude/todos/x.jsonl")).toBe(false);
  expect(isClaudeLog("")).toBe(false);
  expect(isClaudeLog(null)).toBe(false);
});

test("the session id is the file's name when it is one", () => {
  expect(sessionIdOf(A_PATH)).toBe(A_ID);
  expect(sessionIdOf(`/h/.claude/projects/-x/${A_ID}/subagents/agent-1.jsonl`)).toBe(null);
  expect(sessionIdOf("/h/.claude/projects/-x/not-an-id.jsonl")).toBe(null);
});

test("a project's directory name is its path with every other character a dash", () => {
  expect(projectSlug("/Users/ada/src/orbit")).toBe("-Users-ada-src-orbit");
  expect(projectSlug("/Users/hutson/code/term.hut")).toBe("-Users-hutson-code-term-hut");
  expect(projectSlug("/srv/my app_2")).toBe("-srv-my-app-2");
});

test("the log reads as user and assistant turns", () => {
  const log = parseClaudeLog(read(A_ID));
  expect(log.sessionId).toBe(A_ID);
  expect(log.cwd).toBe("/Users/ada/src/orbit");
  expect(log.title).toBe("orbit docs pass"); // a custom title beats the first prompt
  expect(log.turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "user", "assistant"]);
  expect(log.turns.map((t) => t.n)).toEqual([0, 1, 2, 3, 4]);
  expect(log.turns[0].at).toBe("2026-09-30T09:00:00.000Z");
  expect(turnText(log.turns[0])).toMatch(/^The orbit README says the tracker polls every second/);
});

test("malformed lines are skipped and counted", () => {
  const log = parseClaudeLog(read(A_ID));
  // A record cut off mid-line and a line that was never JSON.
  expect(log.skipped).toBe(2);
  expect(parseClaudeLog("").turns).toEqual([]);
  expect(parseClaudeLog("\n\n").skipped).toBe(0);
  expect(parseClaudeLog("[1,2]\n42\nnull\n").turns).toEqual([]);
});

test("an assistant turn spans its streamed lines and its tool calls; tool results fold into their call", () => {
  const log = parseClaudeLog(read(A_ID));
  const turn = log.turns[1];
  // Thinking is dropped; the text and both calls are one turn, and the tool
  // results (user records) open no turn of their own.
  expect(turn.blocks.map((b) => b.kind)).toEqual(["text", "tool", "tool", "text"]);
  const [, bash, readCall] = turn.blocks;
  expect(bash).toMatchObject({ name: "Bash", line: 'grep -rn "POLL" src/ …', status: "ok" });
  expect(readCall).toMatchObject({ name: "Read", line: "/Users/ada/src/orbit/docs/missing.md", status: "error" });
  expect(turnText(turn)).toBe(
    "Looking for the poll interval in the tracker.\n\nThe tracker polls every five seconds (POLL_MS = 5000), not every second. I'll update the README.",
  );
  // A call whose result never came is neither ok nor failed.
  const last = log.turns[4];
  expect(last.blocks[0]).toMatchObject({ kind: "tool", name: "Edit", line: "/Users/ada/src/orbit/README.md", status: null });
});

test("meta records, command output, reminders and side chains stay out of the transcript", () => {
  const log = parseClaudeLog(read(A_ID));
  const all = log.turns.map(turnText).join("\n");
  expect(all).not.toContain("local-command");
  expect(all).not.toContain("Set model to sonnet");
  expect(all).not.toContain("system-reminder");
  expect(all).not.toContain("subagent chatter");
  // A slash command reads as the user typed it.
  expect(turnText(log.turns[2])).toBe("/model sonnet");
  expect(turnText(log.turns[3])).toBe("Also mention the backoff in the troubleshooting section.");
});

test("an interruption is a note, not something the user said", () => {
  const log = parseClaudeLog(read(B_ID));
  expect(log.title).toBe("tracker-backoff-tests"); // the CLI's own title
  expect(log.turns.map((t) => t.role)).toEqual(["user", "assistant", "note", "user", "assistant"]);
  expect(turnText(log.turns[2])).toBe("Request interrupted by user");
});

test("with no title record, the first prompt names the session", () => {
  const text = read(B_ID).split("\n").slice(1).join("\n");
  expect(parseClaudeLog(text).title).toBe("Write tests for the tracker backoff.");
  const long = JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(200) } });
  expect(parseClaudeLog(long).title.length).toBeLessThanOrEqual(80);
});

test("a tool call is one line: its command, its file, or its first string", () => {
  expect(toolLine("Bash", { command: "ls\npwd" })).toBe("ls …");
  expect(toolLine("Grep", { pattern: "TODO", path: "src" })).toBe("TODO");
  expect(toolLine("WebFetch", { url: "https://example.com", prompt: "x" })).toBe("https://example.com");
  expect(toolLine("mcp__x__y", { n: 3, q: "  hello   world " })).toBe("hello world");
  expect(toolLine("Odd", {})).toBe("");
  expect(toolLine("Bash", { command: "y".repeat(400) }).length).toBeLessThanOrEqual(121);
});

// --- search ---------------------------------------------------------------------

const logs = () => [
  { path: A_PATH, log: parseClaudeLog(read(A_ID)) },
  { path: B_PATH, log: parseClaudeLog(read(B_ID)) },
];

test("the query is its words, lowercased", () => {
  expect(queryWords("  Fake   CLOCK ")).toEqual(["fake", "clock"]);
  expect(queryWords("")).toEqual([]);
});

test("a turn matches when it has every word, in any order", () => {
  const hits = searchLogs(logs(), "seconds poll");
  expect(hits.map((h) => [h.path, h.n])).toEqual([[A_PATH, 1]]);
  expect(hits[0]).toMatchObject({ title: "orbit docs pass", role: "assistant", sessionId: A_ID });
  // "backoff" is said in both sessions; the newer session comes first.
  expect(searchLogs(logs(), "backoff").map((h) => [h.path, h.n])).toEqual([
    [B_PATH, 0], [B_PATH, 1], [A_PATH, 3], [A_PATH, 4],
  ]);
  expect(searchLogs(logs(), "backoff clock")).toEqual([]);
  expect(searchLogs(logs(), "")).toEqual([]);
});

test("only what was said is searched: tool calls, notes and dropped records are not", () => {
  expect(searchLogs(logs(), "missing.md")).toEqual([]); // a tool call's file
  expect(searchLogs(logs(), "interrupted")).toEqual([]); // a note
  expect(searchLogs(logs(), "chatter")).toEqual([]); // a side chain
  expect(searchLogs(logs(), "sonnet").map((h) => h.n)).toEqual([2]); // the slash command the user typed
});

test("the result count is capped", () => {
  expect(searchLogs(logs(), "the", { limit: 2 }).length).toBe(2);
});

test("a snippet is a window around the first match, with every word marked", () => {
  const text = "alpha ".repeat(40) + "the tracker   polls\nevery five seconds " + "omega ".repeat(40);
  const s = snippetOf(text, ["seconds", "tracker"], 60);
  expect(s.text.startsWith("…")).toBe(true);
  expect(s.text.endsWith("…")).toBe(true);
  expect(s.text).toContain("the tracker polls every five seconds"); // whitespace collapsed
  const marked = s.marks.map(([a, b]) => s.text.slice(a, b));
  expect(marked).toEqual(["tracker", "seconds"]);
  // Short text: whole, no ellipses; case-insensitive marks.
  const t = snippetOf("Fake Clock here", ["clock"]);
  expect(t).toEqual({ text: "Fake Clock here", marks: [[5, 10]] });
});

test("search hits carry a snippet of the turn", () => {
  const [hit] = searchLogs(logs(), "fake clock");
  expect(hit.path).toBe(B_PATH);
  expect(hit.snippet.text).toBe("Use a fake clock, never sleep in tests.");
  expect(hit.snippet.marks.map(([a, b]) => hit.snippet.text.slice(a, b))).toEqual(["fake", "clock"]);
});
