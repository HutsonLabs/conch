// Pins the Sessions view's decisions (ui/src/agentSessions.js): which shells
// are agent sessions, what an agent's screen says about it (working, waiting
// on a permission prompt and what it asks, an error, running subagents), and
// how the listing becomes cards. Everything here is read-only: the screen is
// tmux_capture's text, and nothing answers what it reads.
import { test, expect } from "bun:test";
import {
  readScreen, cardStatus, sessionCards, orderCards, filterCards, waitingCount, groupCards, sessionName, askText,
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
