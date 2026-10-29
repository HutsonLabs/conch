// claudeBranch.js: branching a Claude Code session — a NEW process,
// `claude --resume <id> --fork-session` (the flags as `claude --help` spells
// them), started in a new split or tab in the session's project directory.
// The original session is never typed into or touched.
import { test, expect } from "bun:test";
import { readFileSync } from "fs";
import {
  BRANCH_LABEL, branchCommand, branchTarget, branchSpecOfLog, branchAction,
} from "../src/claudeBranch.js";
import { parseClaudeLog } from "../src/claudeLog.js";

const ID = "5f0c8a2e-3b1d-4e6a-9c7f-2d8e1a4b6c90";
const LOG_PATH = `/Users/ada/.claude/projects/-Users-ada-src-orbit/${ID}.jsonl`;
const fixture = () =>
  parseClaudeLog(readFileSync(new URL(`./support/claude-log/-Users-ada-src-orbit/${ID}.jsonl`, import.meta.url), "utf8"));

test("the command resumes the session as a fork, from its project directory", () => {
  const b = branchCommand({ sessionId: ID, cwd: "/Users/ada/src/orbit" });
  expect(b.ok).toBe(true);
  expect(b.argv).toEqual(["claude", "--resume", ID, "--fork-session"]);
  expect(b.text).toBe(`cd /Users/ada/src/orbit && claude --resume ${ID} --fork-session`);
});

test("a directory a shell would split or expand is quoted", () => {
  expect(branchCommand({ sessionId: ID, cwd: "/Users/ada/my work/$HOME `x`" }).text)
    .toBe(`cd "/Users/ada/my work/\\$HOME \\\`x\\\`" && claude --resume ${ID} --fork-session`);
  expect(branchCommand({ sessionId: ID, cwd: "~/src/orbit" }).text)
    .toBe(`cd ~/src/orbit && claude --resume ${ID} --fork-session`);
  expect(branchCommand({ sessionId: ID, cwd: '/tmp/a "b"' }).text)
    .toBe(`cd "/tmp/a \\"b\\"" && claude --resume ${ID} --fork-session`);
});

test("no session id, or one that isn't, means nothing to branch", () => {
  for (const sessionId of [null, undefined, "", "not-a-session", `${ID}; rm -rf ~`]) {
    const b = branchCommand({ sessionId, cwd: "/Users/ada/src/orbit" });
    expect([sessionId, b.ok]).toEqual([sessionId, false]);
    expect(b.why).toMatch(/session id/);
  }
});

test("without the session's directory there is nowhere to resume it", () => {
  for (const cwd of [null, "", "relative/dir"]) {
    const b = branchCommand({ sessionId: ID, cwd });
    expect([cwd, b.ok]).toEqual([cwd, false]);
    expect(b.why).toMatch(/directory/);
  }
});

test("a transcript's session is its file name; its directory is the one it ran in", () => {
  const spec = branchSpecOfLog(LOG_PATH, fixture());
  expect(spec).toEqual({ sessionId: ID, cwd: "/Users/ada/src/orbit" });
  // A subagent's log is no session `claude --resume` knows.
  const sub = branchSpecOfLog(`/Users/ada/.claude/projects/-x/${ID}/subagents/agent-a1.jsonl`, fixture());
  expect(sub.sessionId).toBe(null);
  expect(branchCommand(sub).ok).toBe(false);
});

test("split when there is a terminal tab to split, a new tab otherwise, nothing at the shell budget", () => {
  expect(branchTarget("split", { hasTab: true, full: false })).toBe("split");
  expect(branchTarget("split", { hasTab: false, full: false })).toBe("tab");
  expect(branchTarget("tab", { hasTab: true, full: false })).toBe("tab");
  expect(branchTarget("split", { hasTab: true, full: true })).toBe(null);
  expect(branchTarget("tab", { hasTab: false, full: true })).toBe(null);
  expect(branchTarget(undefined, { hasTab: true })).toBe("split");
});

test("the transcript header's button: enabled with the command in its tooltip, else dimmed with the reason", () => {
  let ran = null;
  const ok = branchAction({ sessionId: ID, cwd: "/Users/ada/src/orbit" }, (b) => (ran = b));
  expect(ok).toMatchObject({ id: "claude-branch", label: BRANCH_LABEL, disabled: false });
  expect(BRANCH_LABEL).toBe("Branch in split");
  expect(ok.title).toContain(`claude --resume ${ID} --fork-session`);
  ok.run();
  expect(ran.text).toBe(`cd /Users/ada/src/orbit && claude --resume ${ID} --fork-session`);

  const off = branchAction({ sessionId: null, cwd: "/Users/ada/src/orbit" }, () => (ran = "no"));
  expect(off.disabled).toBe(true);
  expect(off.title).toMatch(/session id/);
  off.run();
  expect(ran).not.toBe("no");
});
