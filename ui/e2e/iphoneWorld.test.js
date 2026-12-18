// The iPhone mockups' world (iphoneWorld.js), pinned: the servers, the
// projects, the agents in every state with the mockups' own words, the
// Changes, Files and Review data — shared by the e2e suites
// (`bootPhone(pw, { world: "iphone" })`) and the design site's demo backend
// (design/app/demo.ts). The first block is plain bun, no browser; the last
// boots the phone on the world and sees its three servers.
import { test, expect, describe } from "bun:test";
import {
  SERVERS, PROJECTS, AGENTS, PROJECT_SESSIONS, CHANGES, FILES, REVIEW, SCREENS, STATES,
  iphoneWorld, unifiedDiff, connOf,
} from "./iphoneWorld.js";

const names = (xs) => xs.map((x) => x.name);
const on = (server) => PROJECTS.filter((p) => p.server === server).map((p) => p.name);
const agent = (id) => AGENTS.find((a) => a.id === id);

describe("the world", () => {
  test("three servers, studio and box up, pi unreachable with the mockups' cause and hint", () => {
    expect(names(SERVERS)).toEqual(["studio", "box", "pi"]);
    expect(SERVERS.map((s) => s.state)).toEqual(["connected", "connected", "disconnected"]);
    const pi = SERVERS[2];
    expect(pi.error.detail).toBe("pi.tail3c1e.ts.net:22 timed out after 10 s");
    expect(pi.error.stage).toBe("connect");
    expect(pi.hint).toBe("Is Tailscale on?");
    expect(pi.lastSeen).toBe("9:12");
    expect(connOf("studio")).toEqual({ host: "studio", user: "hutson" });
  });

  test("the projects per server, with branches and ahead/behind (projects A, B; project header)", () => {
    expect(on("studio")).toEqual(["term.hut", "hut-docs", "dotfiles"]);
    expect(on("box")).toEqual(["hut-server", "vtparse"]);
    expect(on("pi")).toEqual(["homelab", "sensors"]);
    const by = Object.fromEntries(PROJECTS.map((p) => [p.name, p]));
    expect([by["term.hut"].branch, by["term.hut"].ahead, by["term.hut"].behind]).toEqual(["ios-now", 2, 1]);
    expect(by["hut-server"].branch).toBe("fix/attach-resize");
    expect(by.vtparse.branch).toBe("perf/table");
    expect(by.sensors.branch).toBe("mqtt-retry");
    for (const n of ["hut-docs", "dotfiles", "homelab"]) expect(by[n].branch).toBe("main");
  });

  test("an agent in every state", () => {
    const states = new Set(AGENTS.map((a) => a.state));
    for (const s of STATES) expect(states.has(s)).toBe(true);
    expect(STATES).toEqual(["waiting", "working", "done", "ended", "error"]);
  });

  test("Now's rows: the mockups' last lines, agents, branches, servers and times (now A, B)", () => {
    const row = (a) => [a.project, a.lastLine, a.agent, a.branch, a.server, a.ago];
    const up = AGENTS.filter((a) => a.server !== "pi");
    expect(up.filter((a) => a.state === "waiting").map(row)).toEqual([
      ["term.hut", "Allow edit to src/lib.rs?", "claude", "main", "studio", "2m"],
      ["hut-server", "Run cargo test -p hut-proto? (y/n)", "claude", "fix/attach-resize", "box", "6m"],
    ]);
    expect(up.filter((a) => a.state === "working").map(row)).toEqual([
      ["vtparse", "Rewriting Parser::advance as a table-driven state machine", "codex", "perf/table", "box", "12m"],
      ["term.hut", "Reading ui/src/mobileNav.js", "claude", "ios-now", "studio", "now"],
    ]);
    expect(up.filter((a) => a.state === "done" || a.state === "ended").map(row)).toEqual([
      ["hut-server", "Opened PR #212: wake holders on SSH reconnect", "claude", "wake-reconnect", "box", "25m"],
      ["vtparse", "All 48 tests pass. Benchmarks in BENCH.md: 2.3× faster on the vttest corpus", "claude", "main", "box", "1h"],
      ["term.hut", "Fixed: the key row no longer jumps when the keyboard docks", "claude", "keyrow-dock", "studio", "2h"],
    ]);
  });

  test("the ended session (states F) and pi's last-known agents (states D)", () => {
    const ended = AGENTS.find((a) => a.state === "ended");
    expect([ended.project, ended.endedAt, ended.title]).toEqual(["hut-server", "9:27", "claude · hut-server"]);
    expect(SCREENS[ended.session]).toContain("ended 9:27 · exit 0");
    const sensors = agent("sensors-wait");
    expect([sensors.server, sensors.state, sensors.lastLine, sensors.lastKnown]).toEqual(["pi", "waiting", "Retry MQTT with backoff? (y/n)", "9:12"]);
    expect(agent("homelab-error").state).toBe("error");
    // Session A: claude in term.hut on studio, waiting at an edit to attach.rs.
    expect(SCREENS[agent("termhut-wait").session]).toContain("Do you want to make this edit to attach.rs?");
  });

  test("project A's sessions as drawn (agents and shells)", () => {
    expect(PROJECT_SESSIONS.project).toBe("term.hut");
    expect(PROJECT_SESSIONS.agents.map((s) => [s.agent, s.state, s.branch, s.lastLine, s.ago])).toEqual([
      ["claude", "waiting", "ios-now", "Allow edit to mobileNav.js?", "2m"],
      ["claude", "working", "ios-projects", "Writing project.html", "now"],
      ["codex", "done", "keyrow-dock", "Fixed sticky Ctrl; tests pass", "40m"],
    ]);
    expect(PROJECT_SESSIONS.shells.map((s) => [s.name, s.state, s.lastLine ?? null, s.ago])).toEqual([
      ["zsh ~/code/term.hut", "running", "$ cargo watch -x test", "14m"],
      ["zsh ui/src", "prompt", null, "1h"],
    ]);
  });

  test("project C's changes: upstream, staged and unstaged with their counts", () => {
    expect([CHANGES.branch, CHANGES.upstream, CHANGES.ahead, CHANGES.behind]).toEqual(["ios-now", "origin/ios-now", 2, 1]);
    const row = (f) => [f.status, f.path, f.added, f.deleted];
    expect(CHANGES.staged.map(row)).toEqual([
      ["M", "ui/src/mobileNav.js", 24, 8],
      ["A", "design/iphone/projects.html", 312, 0],
    ]);
    expect(CHANGES.unstaged.map(row)).toEqual([
      ["M", "ui/src/keyRow.js", 6, 3],
      ["M", "ui/mobile.css", 41, 17],
      ["D", "ui/src/mobileTabs.js", 0, 208],
      ["U", "design/iphone/project.html", 0, 0],
    ]);
  });

  test("project B's files: term.hut/ui/src as drawn", () => {
    const rows = FILES["/Users/hutson/code/term.hut/ui/src"];
    expect(rows.map((e) => e.name)).toEqual(["themes", "workers", "keyRow.js", "mobileNav.js", "mobileStore.js", "mobileUi.js", "mobileViewport.js"]);
    expect(FILES["/Users/hutson/code/term.hut/ui/src/themes"]).toHaveLength(14);
    expect(FILES["/Users/hutson/code/term.hut/ui/src/workers"]).toHaveLength(3);
    expect(rows.find((e) => e.name === "mobileUi.js").size).toBe(52 * 1024);
  });

  test("the review target (review A–D): summary, files with turns, commits, hunks", () => {
    expect([REVIEW.project, REVIEW.branch, REVIEW.server, REVIEW.turns]).toEqual(["term.hut", "keyrow-dock", "studio", 3]);
    expect(REVIEW.title).toBe("The key row holds its place when the keyboard docks");
    expect(REVIEW.files.map((f) => [f.status, f.dir, f.name, f.turn, f.added, f.deleted])).toEqual([
      ["M", "ui/src", "mobileTyping.js", 2, 17, 3],
      ["M", "ui", "mobile.css", 2, 7, 2],
      ["M", "ui/src", "mobileUi.js", 1, 4, 2],
      ["A", "ui/test", "mobileTyping.test.js", 3, 58, 0],
      ["M", "docs", "mobile.md", 3, 3, 1],
    ]);
    const sum = REVIEW.files.reduce((n, f) => [n[0] + f.added, n[1] + f.deleted], [0, 0]);
    expect(sum).toEqual([REVIEW.added, REVIEW.deleted]);
    expect([REVIEW.added, REVIEW.deleted]).toEqual([89, 8]);
    expect(REVIEW.commits.map((c) => c.hash)).toEqual(["a1f3c9e", "7be20d4", "0c91e5a"]);
    expect(REVIEW.notMine.map((f) => [f.name, f.who])).toEqual([["keyRow.js", "you, in the editor"]]);
    const typing = REVIEW.files[0];
    expect(typing.hunks.map((h) => [h.oldStart, h.newStart, h.title])).toEqual([[12, 12, "imports"], [84, 91, "placeRow(kb)"], [140, 154, "mountTyping(host)"]]);
    const diff = unifiedDiff(REVIEW.files[1]);
    expect(diff).toContain("@@ -515,");
    expect(diff).toContain("+  transition: bottom .25s cubic-bezier(.2, .8, .2, 1);");
    expect(unifiedDiff(typing)).toContain("@@ -84,5 +91,9 @@ placeRow(kb)");
    // The review is of the done term.hut agent on keyrow-dock.
    expect(agent(REVIEW.agent).branch).toBe("keyrow-dock");
  });
});

describe("the world's backend", () => {
  const w = iphoneWorld({ nowMs: 1_000_000_000_000 });
  const H = w.handlers();
  const [studio, box, pi] = SERVERS.map((s) => s.conn);

  test("anchors_load: every project anchored on its server, the servers named", () => {
    const doc = H.anchors_load({});
    expect(doc.servers).toEqual([studio, box, pi]);
    expect(doc.anchors).toHaveLength(7);
    expect(doc.anchors.every((a) => a.connection)).toBe(true);
    expect(Object.values(doc.serverNames)).toEqual(["studio", "box", "pi"]);
  });

  test("remote_state: up, up, and pi down with its error; agents_list rows per server", async () => {
    expect(H.remote_state({ conn: studio })).toEqual({ state: "connected" });
    expect(H.remote_state({ conn: pi }).state).toBe("disconnected");
    expect(H.remote_state({ conn: pi }).error.detail).toContain("timed out");
    const rows = H.agents_list({ conn: box });
    expect(rows.map((r) => r.meta.label)).toEqual(["hut-server", "vtparse", "hut-server", "vtparse"]);
    expect(() => H.agents_list({ conn: pi })).toThrow();
  });

  test("git status, the Changes snapshot, and fs listings", () => {
    expect(H.git_status({ path: "/home/dev/code/vtparse", conn: box }).branch).toBe("perf/table");
    const snap = H.git_status_watch({ root: "/Users/hutson/code/term.hut", conn: studio });
    expect(snap.entries.map((e) => [e.path, e.index, e.work])).toEqual([
      ["ui/src/mobileNav.js", "M", ""],
      ["design/iphone/projects.html", "A", ""],
      ["ui/src/keyRow.js", "", "M"],
      ["ui/mobile.css", "", "M"],
      ["ui/src/mobileTabs.js", "", "D"],
      ["design/iphone/project.html", "", "U"],
    ]);
    expect(H.fs_list({ path: "/Users/hutson/code/term.hut/ui/src", conn: studio }).total).toBe(7);
  });
});

// One boot on the fake backend: the phone sees studio, box and pi.
const { browserPath, playwright } = await import("./harness.js");
const pw = await playwright();
const ready = !!pw && !!browserPath();

describe.skipIf(!ready)("the phone on the world", () => {
  test("boots with the three servers, studio and box up, pi disconnected", async () => {
    const { bootPhone } = await import("./mobileFixture.js");
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-srv").length === 3);
      const titles = await ui.page.$$eval(".m-srv .m-tx-title", (els) => els.map((e) => e.textContent.trim()));
      expect(titles).toEqual(["studio", "box", "pi"]);
      await ui.page.waitForFunction(() => /disconnected/.test(document.querySelectorAll(".m-srv small")[2]?.textContent ?? ""));
      const subs = await ui.page.$$eval(".m-srv small", (els) => els.map((e) => e.textContent.trim()));
      expect(subs).toEqual(["3 projects", "2 projects", "disconnected · 2 projects"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, 60_000);
});
