// Pins the Sessions view's decisions (ui/src/agentSessions.js): which shells
// are agent sessions, what an agent's screen says about it (working, waiting
// on a permission prompt and what it asks, an error, running subagents), and
// how the listing becomes cards. Everything here is read-only: the screen is
// tmux_capture's text, and nothing answers what it reads.
import { test, expect } from "bun:test";
import {
  readScreen, cardStatus, sessionCards, orderCards, filterCards, waitingCount, groupCards, sessionName, askText,
  matchClaude, panePid, claudeStreams, claudeWhere, placeFor, backgroundCards, elapsed,
  claudeAsk, claudeDoing, endable, endPrompt, restingCards, agentPanes, cardRef,
  STATUS_LABEL,
} from "../src/agentSessions.js";

const w = (session, project, command, extra = {}) => ({
  window: `@${session}`, session, project, dead: false, pid: 1, activity: 1000, clients: 1, command, cwd: "/p", ...extra,
});
const keyOf = (c) => `ssh:${c.host}`;
const labelOf = (c) => (c ? c.host : "This Mac");

// Claude Code's permission prompt, boxed (older) and ruled (2.x).
const BOXED = `
⏺ Bash(cargo test -p provenance)
  ⎿  test result: ok. 48 passed; 0 failed

╭──────────────────────────────────────────────────────────────╮
│ Bash command                                                 │
│                                                              │
│   cargo publish -p provenance                                │
│   Publish provenance 0.4.2 to crates.io                      │
│                                                              │
│ Do you want to proceed?                                      │
│ ❯ 1. Yes                                                     │
│   2. Yes, and don't ask again for cargo publish commands     │
│   3. No, and tell Claude what to do differently (esc)        │
╰──────────────────────────────────────────────────────────────╯
`;
const RULED = `
⏺ Update(Cargo.toml)
────────────────────────────────────────────────────────────────
 Edit file
 Cargo.toml
 ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
  2 -version = "0.4.1"
  2 +version = "0.4.2"
 ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 Do you want to make this edit to Cargo.toml?
 ❯ 1. Yes
   2. Yes, allow all edits during this session (shift+tab)
   3. No, and tell Claude what to do differently (esc)
`;
const WORKING = `
⏺ Task(Explore: find every reconnect call site)
  ⎿  Searching… (14 tool uses)
⏺ Task(Check keepalive defaults on Linux)
  ⎿  Reading ssh_config(5)…
⏺ Task(Read the old notes)
  ⎿  Done (3 tool uses · 4.1k tokens · 12s)

✶ Waddling… (4m 12s · ↑ 2.1k tokens · esc to interrupt)
`;

test("a Bash permission prompt is a wait, and the ask is the tool and its command", () => {
  const s = readScreen(BOXED);
  expect(s.ask).toEqual({ tool: "Bash", verb: "run", target: "cargo publish -p provenance" });
  expect(s.working).toBe(false);
  expect(askText(s.ask)).toBe("Bash wants to run cargo publish -p provenance");
});

test("an edit prompt names the file", () => {
  expect(readScreen(RULED).ask).toEqual({ tool: "Edit", verb: "edit", target: "Cargo.toml" });
});

test("a create prompt and an unknown prompt", () => {
  const create = " Create file\n notes.md\n\n # Notes\n\n Do you want to create notes.md?\n ❯ 1. Yes\n   2. No";
  expect(readScreen(create).ask).toEqual({ tool: "Write", verb: "create", target: "notes.md" });
  const other = " Something new\n\n Do you want to allow this?\n ❯ 1. Yes\n   2. No";
  expect(readScreen(other).ask).toEqual({ tool: "Claude", verb: null, target: "Do you want to allow this?" });
});

test("a question without the numbered choices under it is not a prompt", () => {
  expect(readScreen("⏺ Do you want to proceed? I can also run the tests first.\n\n> ").ask).toBe(null);
});

test("a prompt scrolled up above newer output is over", () => {
  expect(readScreen(BOXED + "\n⏺ Bash(cargo publish -p provenance)\n  ⎿  Uploading…\n\n✶ Thinking… (esc to interrupt)\n").ask).toBe(null);
});

test("working: the spinner's interrupt hint; subagents: running Tasks, not finished ones", () => {
  const s = readScreen(WORKING);
  expect(s.working).toBe(true);
  expect(s.subagents).toBe(2);
  expect(readScreen("✶ Waiting on 3 subagents… (esc to interrupt)").subagents).toBe(3);
  // An idle screen runs nothing, whatever its history says.
  expect(readScreen(WORKING.replace("esc to interrupt", "")).subagents).toBe(0);
});

// An idle prompt with a workflow fanned out behind it: the footer's progress
// line is the only sign of work (no spinner, no interrupt hint).
const STREAMING = [
  "⏺ Workflow(Land the audit streams, one worktree agent per stream)",
  "  ⎿  Running in background · /workflows to monitor and save",
  "",
  "✻ Waiting for 1 dynamic workflow to finish",
  "─".repeat(40),
  "❯ how are the streams doing?",
  "─".repeat(40),
  "  ⏵⏵ bypass permissions on · 13 shells · ↓ to manage",
  "",
  "  ◯ responsive-audit-streams  ▰▰▰▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱  2/11 · 7m08s · ↓ 1.4m tokens",
].join("\n");

test("streams: a footer workflow is work behind an idle prompt, with its progress", () => {
  const s = readScreen(STREAMING);
  expect(s.working).toBe(true);
  expect(s.streams).toEqual([{ name: "responsive-audit-streams", done: 2, total: 11, elapsed: "7m08s" }]);
  // Every agent in: still shown, no longer work.
  const done = readScreen(STREAMING.replace("2/11", "11/11"));
  expect(done.working).toBe(false);
  expect(done.streams[0].done).toBe(11);
  // A transcript quoting a progress line (a capture, a paste) is above the prompt.
  const quoted = ["  ◯ other-run  ▱▱▱▱▱▱  0/4 · 1m02s", "❯ ", "  ⏵⏵ accept edits on"].join("\n");
  expect(readScreen(quoted)).toMatchObject({ working: false, streams: [] });
});

test("cards: a stream's unfinished agents count as running subagents", () => {
  const hosts = [{ conn: null, sessions: [{ session: "hut_s", project: "editor", command: "claude", window: "@1", activity: 0 }] }];
  const [c] = sessionCards(hosts, new Map(), new Map([["|hut_s", STREAMING]]), () => "", () => "Local", 0);
  expect(c).toMatchObject({ status: "working", subagents: 9 });
  expect(c.streams).toHaveLength(1);
});

test("an API error at the end of an idle screen is an error", () => {
  const s = readScreen("⏺ Bash(scripts/smoke-deb.sh)\n  ⎿  Error: dpkg failed\n⏺ API Error: the run stopped.\n\n> ");
  expect(s.error).toBe(true);
  // A tool's error mid-run is not the session's.
  expect(readScreen("  ⎿  Error: dpkg failed\n✶ Thinking… (esc to interrupt)").error).toBe(false);
  expect(readScreen("").error).toBe(false);
});

test("status: dead or errored, then waiting, working, finished (rang or recent), idle", () => {
  const now = 10_000_000;
  const quiet = { working: false, ask: null, error: false, subagents: 0 };
  expect(cardStatus({ dead: true, screen: quiet, rang: false, activity: now / 1000, now })).toBe("error");
  expect(cardStatus({ screen: { ...quiet, error: true }, activity: 0, now })).toBe("error");
  expect(cardStatus({ screen: { ...quiet, ask: { tool: "Bash" } }, now })).toBe("waiting");
  expect(cardStatus({ screen: { ...quiet, working: true }, now })).toBe("working");
  expect(cardStatus({ screen: quiet, rang: true, activity: 0, now })).toBe("done");
  expect(cardStatus({ screen: quiet, activity: now / 1000 - 60, now })).toBe("done");
  expect(cardStatus({ screen: quiet, activity: now / 1000 - 3600, now })).toBe("idle");
  expect(cardStatus({ screen: null, activity: null, now })).toBe("idle");
  expect(STATUS_LABEL.waiting).toBe("waiting on you");
  expect(STATUS_LABEL.done).toBe("finished");
});

test("a session's name: the agent's own title without its spinner, else the agent and project", () => {
  expect(sessionName("✳ Publish provenance 0.4.2", "Claude Code", "provenance")).toBe("Publish provenance 0.4.2");
  expect(sessionName("⠂ Fix ssh reconnect backoff", "Claude Code", "term.hut")).toBe("Fix ssh reconnect backoff");
  expect(sessionName("✳ Claude Code", "Claude Code", "term.hut")).toBe("Claude Code · term.hut");
  expect(sessionName("", "Codex", "api")).toBe("Codex · api");
});

test("cards: one per agent shell, on every host, counting the project's shells", () => {
  const box = { host: "box" };
  const hosts = [
    { conn: null, sessions: [
      w("hut_a", "provenance", "claude"),
      w("hut_b", "provenance", "zsh"),
      w("hut_c", "term.hut", "2.1.296", { activity: 2000 }),
      w("hut_d", "term.hut", "vim"),
      w("hut_e", "term.hut", "cargo"),
    ] },
    { conn: box, sessions: [w("hut_x", "api", "codex", { activity: null })] },
  ];
  const open = new Map([
    ["|hut_a", { termId: "t1", title: "✳ Publish provenance 0.4.2", live: true, rang: false }],
    ["|hut_c", { termId: "t3", title: "✶ Fix ssh reconnect backoff", live: false, rang: true }],
  ]);
  const screens = new Map([["|hut_a", BOXED], ["ssh:box|hut_x", WORKING]]);
  const cards = sessionCards(hosts, open, screens, keyOf, labelOf, 3000 * 1000);
  expect(cards.map((c) => c.id)).toEqual(["|hut_a", "|hut_c", "ssh:box|hut_x"]);
  const [a, c, x] = cards;
  expect(a).toMatchObject({
    name: "Publish provenance 0.4.2", status: "waiting", host: "This Mac", hostKey: "", project: "provenance",
    session: "hut_a", agent: "claude", shells: 2, subagents: 0, tab: { termId: "t1" },
    ask: { tool: "Bash", verb: "run", target: "cargo publish -p provenance" },
  });
  expect(c).toMatchObject({ name: "Fix ssh reconnect backoff", status: "done", shells: 3, ask: null });
  expect(x).toMatchObject({ name: "Codex · api", status: "working", host: "box", subagents: 2, shells: 1, conn: box });
});

test("an agent whose process exited keeps the desktop's error status, and says it ended and when (the iPhone's \"Ended · 21:27\")", () => {
  const hosts = [{ conn: null, sessions: [
    w("hut_a", "p", "claude", { dead: true, activity: 5000 }),
    w("hut_b", "p", "claude", { activity: 5000 }),
    w("hut_c", "p", "claude", { dead: true, activity: null }),
  ] }];
  // A screen read that failed is an error too, but the process is still there.
  const screens = new Map([["|hut_b", "  ⎿  Error: dpkg failed\n❯ "]]);
  const [a, b, c] = sessionCards(hosts, new Map(), screens, keyOf, labelOf, 6000 * 1000);
  expect(a).toMatchObject({ status: "error", ended: true, endedAt: 5000 * 1000 });
  expect(b).toMatchObject({ ended: false, endedAt: null });
  expect(c).toMatchObject({ status: "error", ended: true, endedAt: null });
});

test("a shell no tab shows is named by its pane's own title (tmux pane_title)", () => {
  const hosts = [{ conn: null, sessions: [
    w("hut_a", "p", "claude", { title: "✳ Draft the notes" }),
    w("hut_b", "p", "2.1.296", { title: "mac.local" }),
  ] }];
  const [a, b] = sessionCards(hosts, new Map(), new Map(), keyOf, labelOf, 0);
  expect(a.name).toBe("Draft the notes");
  // A tab's title is fresher than the listing's.
  const open = new Map([["|hut_a", { termId: "t", title: "✳ Ship it", live: true }]]);
  expect(sessionCards(hosts, open, new Map(), keyOf, labelOf, 0)[0].name).toBe("Ship it");
  // Before an agent sets one, tmux's default is the host name; it reads as
  // one until the agent's first title lands.
  expect(b.name).toBe("mac.local");
});

test("order: what needs you first, then newest activity", () => {
  const c = (id, status, activity) => ({ id, status, activity });
  const out = orderCards([c("i", "idle", 9), c("d1", "done", 1), c("w", "working", 5), c("d2", "done", 7), c("q", "waiting", 0), c("e", "error", 0)]);
  expect(out.map((x) => x.id)).toEqual(["q", "e", "w", "d2", "d1", "i"]);
});

test("filter by name, project or host; the waiting count; groups by host in order", () => {
  const cards = [
    { id: "1", name: "Publish provenance", project: "provenance", host: "This Mac", status: "waiting" },
    { id: "2", name: "Fix backoff", project: "term.hut", host: "box", status: "working" },
    { id: "3", name: "Notes", project: "term.hut", host: "This Mac", status: "waiting" },
  ];
  expect(filterCards(cards, "PROV").map((c) => c.id)).toEqual(["1"]);
  expect(filterCards(cards, "box").map((c) => c.id)).toEqual(["2"]);
  expect(filterCards(cards, "term").map((c) => c.id)).toEqual(["2", "3"]);
  expect(filterCards(cards, "  ").length).toBe(3);
  expect(waitingCount(cards)).toBe(2);
  expect(groupCards(cards).map(([h, cs]) => [h, cs.map((c) => c.id)])).toEqual([["This Mac", ["1", "3"]], ["box", ["2"]]]);
});

// --- The CLI's own state (claude_state) ----------------------------------------

const sess = (o) => ({
  pid: 1, sessionId: "s1", name: null, kind: "interactive", status: "idle", cwd: "/r/app", updatedAt: 0,
  jobId: null, jobState: null, jobDetail: null, repo: "/r/app", worktree: null, branch: "main", workflows: [], ...o,
});
const EDITOR = sess({
  pid: 25698, sessionId: "ed", name: "editor", kind: "bg", status: "busy", cwd: "/r/editor", repo: "/r/editor",
  jobDetail: "11 stream agents running; merging A→K after they report",
  workflows: [{
    id: "wf_1", name: "responsive-audit-streams", startedAt: 1_000, updatedAt: 2_000, finished: false,
    agents: [
      { id: "a1", label: "stream-a", phase: "Streams", done: true, worktree: "/r/editor/.worktrees/wf-0" },
      { id: "a2", label: "stream-b", phase: "Streams", done: false, worktree: "/r/editor/.worktrees/wf-1" },
      { id: "a3", label: "stream-c", phase: "Streams", done: false, worktree: null },
    ],
  }],
});

test("matching: a pane's own session by pid; a claude agents client by the name in its title, in its directory", () => {
  const mine = sess({ pid: 46642, sessionId: "th", name: "term-hut-6f" });
  const otherEditor = sess({ pid: 9, sessionId: "ed2", name: "editor", kind: "bg", cwd: "/r/elsewhere", repo: "/r/elsewhere", updatedAt: 99 });
  const state = {
    sessions: [mine, EDITOR, otherEditor],
    panes: [
      { panePid: 100, pid: 46642, sessionPid: 46642, client: false },
      { panePid: 200, pid: 7497, sessionPid: null, client: true },
      { panePid: 300, pid: 42954, sessionPid: null, client: true },
    ],
  };
  expect(matchClaude({ pid: 100, cwd: "/r/app" }, "✳ anything", state)).toBe(mine);
  // Two sessions named "editor": the one in the pane's directory, though the other is newer.
  expect(matchClaude({ pid: 200, cwd: "/r/editor" }, "✳ editor", state)).toBe(EDITOR);
  expect(matchClaude({ pid: 200, cwd: "/r/elsewhere" }, "✻ editor", state)).toBe(otherEditor);
  // The fleet list shows no one session; a pane with no claude has none.
  expect(matchClaude({ pid: 300, cwd: "/r/editor" }, "2 awaiting input · claude agents", state)).toBe(null);
  expect(matchClaude({ pid: 400, cwd: "/r/editor" }, "✳ editor", state)).toBe(null);
  expect(matchClaude({ pid: 200, cwd: "/r/editor" }, "✳ editor", null)).toBe(null);
});

test("a busy session or a running stream is working, whatever the screen says", () => {
  const now = 10_000_000;
  expect(cardStatus({ screen: null, claude: EDITOR, now })).toBe("working");
  const idleStreaming = { ...EDITOR, status: "idle" };
  expect(cardStatus({ claude: idleStreaming, now })).toBe("working");
  const allIn = { ...idleStreaming, workflows: [{ ...EDITOR.workflows[0], agents: EDITOR.workflows[0].agents.map((a) => ({ ...a, done: true })) }] };
  expect(cardStatus({ claude: allIn, activity: 0, now })).toBe("idle");
  // The ask still comes from the screen, and outranks busy.
  expect(cardStatus({ screen: { ask: { tool: "Bash" } }, claude: EDITOR, now })).toBe("waiting");
});

test("streams from the journal: progress, elapsed, and the agents still running with their worktrees", () => {
  expect(claudeStreams(EDITOR, 1_000 + 428_000)).toEqual([{
    name: "responsive-audit-streams", done: 1, total: 3, elapsed: "7m08s", live: true,
    running: [{ label: "stream-b", worktree: "/r/editor/.worktrees/wf-1" }, { label: "stream-c", worktree: null }],
  }]);
  expect(elapsed(3_725_000)).toBe("1h02m");
  expect(elapsed(9_000)).toBe("9s");
});

test("worktrees: a session in a linked worktree is filed under its repo's project", () => {
  const wt = sess({
    sessionId: "sp", name: "spaces", kind: "bg", status: "busy", cwd: "/r/spaces/.claude/worktrees/pocket-filter",
    repo: "/r/spaces", worktree: "/r/spaces/.claude/worktrees/pocket-filter", branch: "worktree-pocket-filter",
  });
  expect(claudeWhere(wt)).toEqual({ worktree: "pocket-filter", branch: "worktree-pocket-filter", path: wt.worktree });
  expect(claudeWhere(EDITOR)).toBe(null);
  const places = [{ path: "/r", project: "root" }, { path: "/r/spaces", project: "spaces" }];
  expect(placeFor(wt, places).project).toBe("spaces"); // the deepest project wins
  // A worktree outside the project's folder still finds it through its repo.
  expect(placeFor(sess({ cwd: "/tmp/wt-x", repo: "/r/spaces" }), places).project).toBe("spaces");
  expect(placeFor(sess({ cwd: "/elsewhere", repo: null }), places)).toBe(null);
});

test("background cards: sessions no pane shows, in a project here; a matched one isn't repeated", () => {
  const wt = sess({ sessionId: "sp", name: "spaces", kind: "bg", status: "busy", cwd: "/r/spaces/.claude/worktrees/p",
    repo: "/r/spaces", worktree: "/r/spaces/.claude/worktrees/p", branch: "p", jobDetail: "fixing the filter" });
  const stray = sess({ sessionId: "x", cwd: "/elsewhere", repo: null });
  const state = { sessions: [EDITOR, wt, stray], panes: [] };
  const places = [{ path: "/r/spaces", project: "spaces" }, { path: "/r/editor", project: "editor" }];
  const got = backgroundCards(state, new Set(["ed"]), places, "Local", 10_000);
  expect(got).toHaveLength(1);
  expect(got[0]).toMatchObject({
    id: "claude|sp", name: "spaces", status: "working", project: "spaces", background: true,
    where: { worktree: "p", branch: "p" }, detail: "fixing the filter", host: "Local", shells: 0,
  });
});

test("cards: a local pane matched to its session takes the files' streams over the screen's", () => {
  const hosts = [{ conn: null, sessions: [{ session: "hut_e", project: "editor", command: "claude", window: "@1", pid: 200, cwd: "/r/editor", activity: 0, title: "✳ editor" }] }];
  const state = { sessions: [EDITOR], panes: [{ panePid: 200, pid: 7497, sessionPid: null, client: true }] };
  const [c] = sessionCards(hosts, new Map(), new Map([["|hut_e", "❯ "]]), () => "", () => "Local", 1_000 + 60_000, state);
  expect(c).toMatchObject({ status: "working", claudeId: "ed", subagents: 2, detail: EDITOR.jobDetail });
  expect(c.streams[0]).toMatchObject({ done: 1, total: 3, elapsed: "1m00s" });
});

test("a pane's pid for matching: its shell's where the listing has it, else its holder's", () => {
  // This machine's rows carry the shell's pid; a host's listing has only
  // the holder's, in its window id, and the holder is the shell's parent.
  expect(panePid({ window: "@h42", pid: 43 })).toBe(43);
  expect(panePid({ window: "@h42", pid: null })).toBe(42);
  expect(panePid({ window: "@3", pid: null })).toBe(null); // a legacy pane's tmux window
  expect(panePid({ window: "@hx", pid: null })).toBe(null);
  expect(panePid(null)).toBe(null);
});

test("cards: a host's holder pane is matched to its Claude session by its holder, read there", () => {
  const conn = { host: "box", user: "dev" };
  const hosts = [{ conn, sessions: [
    { session: "hut_i_sh_a", project: "editor", command: "claude", window: "@h900", pid: null, cwd: "/r/editor", activity: 0, title: "✳ editor" },
    { session: "hut_i_sh_b", project: "editor", command: "claude", window: "@h950", pid: null, cwd: "/r/editor", activity: 0 },
  ] }];
  // The host's claude_state, asked with the holders' pids: the claude under
  // holder 900 is EDITOR; nothing runs under 950's.
  const state = { sessions: [{ ...EDITOR, pid: 7497 }], panes: [{ panePid: 900, pid: 7497, sessionPid: 7497, client: false }] };
  const claude = new Map([["box", state]]);
  const screens = new Map([["box|hut_i_sh_b", BOXED]]);
  const [a, b] = sessionCards(hosts, new Map(), screens, () => "box", () => "box", 1_000 + 60_000, claude);
  expect(a).toMatchObject({ status: "working", claudeId: "ed", hostKey: "box" });
  expect(a.streams[0]).toMatchObject({ done: 1, total: 3 });
  // The other goes by its screen: the holder's, read on the host.
  expect(b).toMatchObject({ status: "waiting", claudeId: null });
  expect(b.ask).toBeTruthy();
  // Another host's state never matches this one's panes.
  const elsewhere = sessionCards(hosts, new Map(), new Map(), () => "box", () => "box", 0, new Map([["other", state]]));
  expect(elsewhere[0].claudeId).toBe(null);
});

test("the CLI's status: shell is working (a command behind an idle prompt), waiting is waiting", () => {
  const now = 10_000_000;
  const shell = sess({ status: "shell", shells: ["desktop/scripts/build.sh --install"] });
  expect(cardStatus({ claude: shell, activity: 0, now })).toBe("working");
  expect(claudeDoing(shell, "working", null)).toBe("background shell");
  expect(cardStatus({ claude: sess({ status: "waiting" }), now })).toBe("waiting");
});

test("a waiting session's ask: its question and options, a tool to approve, or the CLI's own words", () => {
  const q = sess({ status: "waiting", waitingFor: "permission prompt", pending: {
    tool: "AskUserQuestion", target: null, question: "How far should the release go?", options: ["TestFlight + spaces", "Build only"], more: 1 } });
  const ask = claudeAsk(q);
  expect(ask).toEqual({ kind: "question", tool: "Claude", verb: null, target: "How far should the release go?",
    options: ["TestFlight + spaces", "Build only"], more: 1 });
  expect(claudeDoing(q, "waiting", ask)).toBe("question for you");

  const bash = sess({ status: "waiting", waitingFor: "permission prompt",
    pending: { tool: "Bash", target: "cargo publish -p provenance", question: null, options: [], more: 0 } });
  expect(askText(claudeAsk(bash))).toBe("Bash wants to run cargo publish -p provenance");
  expect(claudeDoing(bash, "waiting", claudeAsk(bash))).toBe("approve Bash");

  const plan = sess({ status: "waiting", pending: { tool: "ExitPlanMode", options: [] } });
  expect(claudeDoing(plan, "waiting", claudeAsk(plan))).toBe("plan to approve");

  // A dialog that isn't a tool call: the pending call (if any) is not the ask.
  const dialog = sess({ status: "waiting", waitingFor: "dialog open", pending: { tool: "Bash", target: "ls", options: [] } });
  expect(claudeAsk(dialog)).toMatchObject({ kind: "input", target: "A dialog is open in its terminal" });
  expect(claudeDoing(dialog, "waiting", claudeAsk(dialog))).toBe("dialog open");
  // A background job's own line wins.
  expect(claudeAsk(sess({ status: "waiting", waitingFor: "input needed", jobNeeds: "choose: retry or edit" })).target).toBe("choose: retry or edit");
  expect(claudeAsk(sess({ status: "busy" }))).toBe(null);
});

test("working, qualified: thinking, the tool in flight, a background shell, a stream", () => {
  expect(claudeDoing(sess({ status: "busy" }), "working")).toBe("thinking");
  expect(claudeDoing(sess({ status: "busy", pending: { tool: "Bash" } }), "working")).toBe("running a command");
  expect(claudeDoing(sess({ status: "busy", pending: { tool: "Edit" } }), "working")).toBe("editing files");
  expect(claudeDoing(sess({ status: "busy", pending: { tool: "mcp__x__y" } }), "working")).toBe("using mcp__x__y");
  expect(claudeDoing({ ...EDITOR, status: "idle" }, "working")).toBe("stream running");
  // The screen alone says only "working".
  expect(claudeDoing(null, "working")).toBe(null);
});

test("cards: a question shows on the card, and the card waits", () => {
  const hosts = [{ conn: null, sessions: [{ session: "hut_d", project: "drift", command: "claude", window: "@1", pid: 500, cwd: "/r/app", activity: 0, title: "✳ drift" }] }];
  const q = sess({ pid: 77, sessionId: "d", status: "waiting", waitingFor: "permission prompt",
    pending: { tool: "AskUserQuestion", question: "Push main?", options: ["Yes", "No"], more: 0 } });
  const state = { sessions: [q], panes: [{ panePid: 500, pid: 77, sessionPid: 77, client: false }] };
  // The screen shows a question dialog the permission parser doesn't know.
  const [c] = sessionCards(hosts, new Map(), new Map([["|hut_d", "☐ Release\n\nPush main?\n\n❯ 1. Yes\n  2. No"]]), () => "", () => "Local", 0, state);
  expect(c).toMatchObject({ status: "waiting", doing: "question for you", ask: { target: "Push main?", options: ["Yes", "No"] } });
  expect(waitingCount([c])).toBe(1);
});

test("cards: a shell running behind an idle prompt is working, with the command", () => {
  const hosts = [{ conn: null, sessions: [{ session: "hut_e", project: "editor", command: "claude", window: "@1", pid: 200, cwd: "/r/editor", activity: 0, title: "✳ editor" }] }];
  const ed = { ...EDITOR, status: "shell", workflows: [], shells: ["desktop/scripts/build.sh --install"], jobDetail: "26.10.4 signed build running" };
  const state = { sessions: [ed], panes: [{ panePid: 200, pid: 7497, sessionPid: null, client: true }] };
  const [c] = sessionCards(hosts, new Map(), new Map([["|hut_e", "✻ Baked for 2m 40s · 1 shell still running\n❯ "]]), () => "", () => "Local", 0, state);
  expect(c).toMatchObject({ status: "working", doing: "background shell", running: ["desktop/scripts/build.sh --install"] });
});

// --- Ending a session (owner request 2026-11-01) -----------------------------

const endCard = (id, status, extra = {}) => ({
  id: `|${id}`, name: id, status, session: id, project: "p", agent: "claude", tab: null, background: false, ...extra,
});

test("only a card with a tmux shell can be ended; finished and idle ones are the resting set", () => {
  const cards = [
    endCard("a", "done"), endCard("b", "idle"), endCard("c", "working"), endCard("d", "waiting"),
    endCard("e", "idle", { background: true, session: null }),
  ];
  expect(endable(cards[0])).toBe(true);
  expect(endable(cards[4])).toBe(false);
  expect(restingCards(cards).map((c) => c.name)).toEqual(["a", "b"]);
});

test("ending always asks, and names work that would be cut off", () => {
  const one = endPrompt([endCard("fix-tests", "idle")]);
  expect(one.title).toBe("End “fix-tests”?");
  expect(one.body).toBe("This stops claude and its shell in p.");
  expect(one.confirmLabel).toBe("End");
  const busy = endPrompt([endCard("ship", "working", { tab: { termId: "t" } })]);
  expect(busy.body).toBe("This stops claude and its shell in p. “ship” is working. A tab showing one says it exited.");
  const many = endPrompt([endCard("a", "done"), endCard("b", "waiting"), endCard("c", "working")]);
  expect(many.title).toBe("End 3 sessions?");
  expect(many.body).toBe("This stops 3 agents and their shells. 2 of them are working or waiting on you.");
  expect(many.confirmLabel).toBe("End 3");
});

// --- Every agent on every server (slice D1) ----------------------------------
//
// The phone has no machine of its own: every agent it shows is on a server,
// in a pane some device (the server's own desktop, a laptop) started, or a
// Claude session no pane shows at all. A server's listing names every holder
// there; these rows keep the other devices' ones, marked, beside ours.

test("a server's listing: this install's holders and every other device's, marked; anything else is left out", () => {
  // As parseWindows(pane_list_remote, installId) reads it.
  const windows = [
    { id: "@h10", name: "hut_mine1_sh_aaaaaa", project: "app", paneKey: "sh_aaaaaa", dead: false, command: "claude", cwd: "/r/app" },
    { id: "@h11", name: "hut_mac0001_sh_bbbbbb", project: "app", paneKey: null, dead: false, command: "codex", cwd: "/r/app" },
    // The server's own desktop's pane: unscoped, a local name there.
    { id: "@h12", name: "hut_sh_cccccc", project: "app", paneKey: null, dead: false, command: "zsh", cwd: "/r/app" },
    // A window someone opened themselves: never ours to show or touch.
    { id: "@3", name: "scratch", project: null, paneKey: null, dead: false, command: "vim", cwd: "/tmp" },
  ];
  const rows = agentPanes(windows, "mine1");
  expect(rows.map((r) => [r.session, r.holder])).toEqual([
    ["hut_mine1_sh_aaaaaa", { install: "mine1", mine: true }],
    ["hut_mac0001_sh_bbbbbb", { install: "mac0001", mine: false }],
    ["hut_sh_cccccc", { install: null, mine: false }],
  ]);
  // The row shape listSessions gives (shellPersist.js): a host's listing
  // has no pid, activity or clients.
  expect(rows[1]).toEqual({
    window: "@h11", session: "hut_mac0001_sh_bbbbbb", project: "app", dead: false,
    pid: null, activity: null, clients: null, command: "codex", cwd: "/r/app",
    holder: { install: "mac0001", mine: false },
  });
  // Without an id of our own, nothing there is ours.
  expect(agentPanes(windows, null).map((r) => r.holder.mine)).toEqual([false, false, false]);
});

test("cards on a server: another device's pane is a card, marked with its holder, and never endable from here", () => {
  const conn = { host: "box", user: "dev" };
  const hosts = [{ conn, sessions: [
    { session: "hut_mac0001_sh_bbbbbb", project: "app", command: "claude", window: "@h900", pid: null, cwd: "/r/app", activity: null,
      holder: { install: "mac0001", mine: false } },
    { session: "hut_mine1_sh_aaaaaa", project: "app", command: "claude", window: "@h950", pid: null, cwd: "/r/app", activity: null,
      holder: { install: "mine1", mine: true } },
  ] }];
  // The host's Claude knows when the session under holder 900 last moved:
  // the card's time, where the listing has none.
  const state = { sessions: [sess({ pid: 77, sessionId: "s9", status: "idle", cwd: "/r/app", updatedAt: 500_000 })],
    panes: [{ panePid: 900, pid: 77, sessionPid: 77, client: false }] };
  const [theirs, ours] = sessionCards(hosts, new Map(), new Map([["box|hut_mac0001_sh_bbbbbb", "⏺ Rewrote the parser\n\n❯ "]]),
    () => "box", () => "box", 600_000, new Map([["box", state]]));
  expect(theirs).toMatchObject({ hostKey: "box", session: "hut_mac0001_sh_bbbbbb", holder: { install: "mac0001", mine: false }, activity: 500, status: "done" });
  expect(theirs.lastLine).toBe("Rewrote the parser");
  expect(endable(theirs)).toBe(false);
  expect(restingCards([theirs, ours]).map((c) => c.session)).toEqual(["hut_mine1_sh_aaaaaa"]);
  expect(ours.holder).toEqual({ install: "mine1", mine: true });
  expect(endable(ours)).toBe(true);
});

test("this machine's cards are as they were: no holder, the listing's own time", () => {
  const hosts = [{ conn: null, sessions: [w("hut_s", "app", "claude", { activity: 900 })] }];
  const [c] = sessionCards(hosts, new Map(), new Map(), keyOf, labelOf, 1_000 * 1000);
  expect(c.holder).toBe(null);
  expect(c.activity).toBe(900);
  expect(c.hostKey).toBe("");
  expect(endable(c)).toBe(true);
});

test("the last line: what the agent last said (its ⏺ or • line), not the prompt, the spinner or a dialog", () => {
  expect(readScreen("⏺ Reading ui/src/mobileNav.js\n\n✶ Working… (esc to interrupt)").lastLine).toBe("Reading ui/src/mobileNav.js");
  expect(readScreen("⏺ First\n  more of it\n⏺ Bash(cargo test)\n  ⎿  ok\n⏺ All 48 tests pass.\n\n> ").lastLine).toBe("All 48 tests pass.");
  expect(readScreen("• Rewriting Parser::advance\n\n› ").lastLine).toBe("Rewriting Parser::advance");
  expect(readScreen("❯ ").lastLine).toBe(null);
  expect(readScreen("").lastLine).toBe(null);
});

test("background cards on a server: its key, connection and name, and the line it last gave", () => {
  const conn = { host: "box", user: "dev" };
  const job = sess({ sessionId: "bg1", name: "conch-server", kind: "bg", status: "waiting", cwd: "/r/app", waitingFor: "input needed",
    jobNeeds: "Run cargo test -p hut-proto? (y/n)", updatedAt: 9_000 });
  const busy = sess({ sessionId: "bg2", name: "docs", kind: "bg", status: "busy", cwd: "/r/app", jobDetail: "writing the guide" });
  const places = [{ path: "/r/app", project: "app" }];
  const [a, b] = backgroundCards({ sessions: [job, busy], panes: [] }, new Set(), places, "box", 10_000, { hostKey: "dev@box:0", conn });
  expect(a).toMatchObject({ id: "claude|dev@box:0|bg1", host: "box", hostKey: "dev@box:0", conn, status: "waiting", background: true, session: null });
  expect(a.lastLine).toBe("Run cargo test -p hut-proto? (y/n)");
  expect(b.lastLine).toBe("writing the guide");
  // This machine's (the desktop's) keep their ids and their empty key.
  const [local] = backgroundCards({ sessions: [busy] }, new Set(), places, "Local", 10_000);
  expect(local).toMatchObject({ id: "claude|bg2", hostKey: "", conn: null, host: "Local" });
});

test("a card's ref: a pane by its holder, a paneless agent by its id, under the project's anchor", () => {
  const anchor = { id: "p7", path: "/r/app" };
  expect(cardRef({ hostKey: "dev@box:0", session: "hut_mac0001_sh_bbbbbb" }, anchor)).toBe("dev@box:0/p7/holder:hut_mac0001_sh_bbbbbb");
  expect(cardRef({ hostKey: "dev@box:0", session: null, background: true, claudeId: "bg1" }, anchor)).toBe("dev@box:0/p7/agent:bg1");
  expect(cardRef({ hostKey: "dev@box:0", session: null, detached: true, agentId: "ag_1" }, anchor)).toBe("dev@box:0/p7/agent:ag_1");
  // Not in a project here, or on this machine (the phone has none): no ref.
  expect(cardRef({ hostKey: "dev@box:0", session: "hut_x" }, null)).toBe(null);
  expect(cardRef({ hostKey: "", session: "hut_x" }, anchor)).toBe(null);
});
