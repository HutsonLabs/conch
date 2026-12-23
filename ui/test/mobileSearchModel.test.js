// The Search tab's model (ui/src/mobileSearchModel.js; design/iphone/search.html
// A, B, C): scopes with counts, dimmed when empty and never reshuffled; the
// groups sessions → projects → commands → files; recents; the no-results
// reason naming the servers, kinds and project count, an offline server
// first; Return opens the first result (Q24: no Top hit row).
import { test, expect, describe } from "bun:test";
import {
  SCOPES, GROUP_ORDER, PER_GROUP, RECENTS_MAX, OPENED_MAX,
  marks, searchModel, emptyReason, addRecent, addOpened, openedRows, openedAgo, firstResult, joinNames,
} from "../src/mobileSearchModel.js";

const NOW = Date.UTC(2026, 11, 18, 9, 41);
const min = (m) => NOW - m * 60_000;

// Search B's world: the term.hut agents on studio, the commands the phone
// has, the files fs_search found.
const SESSIONS = [
  { ref: "s/termhut/holder:done", agent: "claude", project: "term.hut", server: "studio",
    card: { status: "done", lastLine: "Fixed: the key row no longer jumps", activity: min(120) / 1000 } },
  { ref: "s/termhut/holder:wait", agent: "claude", project: "term.hut", server: "studio",
    card: { status: "waiting", lastLine: "Allow edit to keyRow.js?", activity: min(2) / 1000 } },
  { ref: "b/vtparse/holder:work", agent: "codex", project: "vtparse", server: "box",
    card: { status: "working", lastLine: "Rewriting Parser::advance", activity: min(12) / 1000 } },
];
const PROJECTS = [
  { id: "termhut", name: "term.hut", server: "studio", branch: "ios-now" },
  { id: "vtparse", name: "vtparse", server: "box", branch: "perf/table" },
];
const COMMANDS = [
  { id: "keys", label: "Customize key rows", kind: "Settings" },
  { id: "copyKey", label: "Copy this iPhone's key", kind: "Settings", sub: "to paste into authorized_keys" },
  { id: "addServer", label: "Add server", kind: "Settings" },
];
const fileHits = (n) => [
  { project: { id: "termhut", name: "term.hut", server: "studio" }, path: "ui/src/keyRow.js" },
  { project: { id: "hutserver", name: "conch-server", server: "box" }, path: "src/ssh/hostkey.rs" },
  ...Array.from({ length: n - 2 }, (_, i) => ({ project: { id: "termhut", name: "term.hut", server: "studio" }, path: `ui/src/themes/key${i}.json` })),
];
const SERVERS = [
  { name: "studio", state: "connected", projects: 3 },
  { name: "box", state: "connected", projects: 2 },
  { name: "pi", state: "disconnected", projects: 2 },
];
const world = (o = {}) => ({ sessions: SESSIONS, projects: PROJECTS, commands: COMMANDS, files: fileHits(14), servers: SERVERS, nowMs: NOW, ...o });

describe("scopes", () => {
  test("All, Sessions, Projects, Files, Commands — the same order, typed or not", () => {
    expect(SCOPES.map((s) => s.label)).toEqual(["All", "Sessions", "Projects", "Files", "Commands"]);
    const a = searchModel(world({ query: "" }));
    const b = searchModel(world({ query: "key" }));
    const c = searchModel(world({ query: "deploy-staging", files: [] }));
    for (const m of [a, b, c]) expect(m.scopes.map((s) => s.id)).toEqual(["all", "sessions", "projects", "files", "commands"]);
  });

  test("search A: before you type, no counts and nothing dimmed; All is on", () => {
    const m = searchModel(world({ query: "  " }));
    expect(m.query).toBe("");
    expect(m.scopes.map((s) => [s.id, s.count, s.dim, s.on])).toEqual([
      ["all", null, false, true], ["sessions", null, false, false], ["projects", null, false, false],
      ["files", null, false, false], ["commands", null, false, false],
    ]);
    expect(m.groups).toEqual([]);
    expect(m.first).toBe(null);
    expect(m.empty).toBe(null);
  });

  test("search B: each chip counts its hits, All the sum; a kind with none stays, dimmed", () => {
    const m = searchModel(world({ query: "key" }));
    expect(m.scopes.map((s) => [s.id, s.count, s.dim])).toEqual([
      ["all", 18, false], ["sessions", 2, false], ["projects", 0, true], ["files", 14, false], ["commands", 2, false],
    ]);
    // A chip's accessible name says its count.
    expect(m.scopes.map((s) => s.label)).toEqual(["All, 18 results", "Sessions, 2", "Projects, none", "Files, 14", "Commands, 2"]);
  });

  test("search C: All 0 is never dimmed; every kind is", () => {
    const m = searchModel(world({ query: "deploy-staging", files: [] }));
    expect(m.scopes.map((s) => [s.id, s.count, s.dim])).toEqual([
      ["all", 0, false], ["sessions", 0, true], ["projects", 0, true], ["files", 0, true], ["commands", 0, true],
    ]);
  });

  test("a scope narrows to its kind, the whole list, and never changes the counts", () => {
    const all = searchModel(world({ query: "key" }));
    const files = searchModel(world({ query: "key", scope: "files" }));
    expect(files.scopes.map((s) => s.count)).toEqual(all.scopes.map((s) => s.count));
    expect(files.scopes.find((s) => s.on).id).toBe("files");
    expect(files.groups.map((g) => g.id)).toEqual(["files"]);
    expect(files.groups[0].rows.length).toBe(14);
    expect(files.groups[0].more).toBe(false);
    // An unknown scope is All.
    expect(searchModel(world({ query: "key", scope: "nope" })).scope).toBe("all");
  });
});

describe("groups", () => {
  test("sessions first, then projects, commands, files; empty groups left out", () => {
    expect(GROUP_ORDER).toEqual(["sessions", "projects", "commands", "files"]);
    const m = searchModel(world({ query: "key" }));
    expect(m.groups.map((g) => [g.id, g.title, g.count])).toEqual([
      ["sessions", "Sessions", 2], ["commands", "Commands", 2], ["files", "Files", 14],
    ]);
    const p = searchModel(world({ query: "vt" }));
    expect(p.groups.map((g) => g.id)).toEqual(["sessions", "projects"]);
  });

  test("All shows a few per group; Show all when there are more", () => {
    expect(PER_GROUP).toBe(3);
    const m = searchModel(world({ query: "key" }));
    const files = m.groups.find((g) => g.id === "files");
    expect(files.rows.length).toBe(PER_GROUP);
    expect(files.more).toBe(true);
    expect(m.groups.find((g) => g.id === "sessions").more).toBe(false);
  });

  test("a session row: waiting first; project · agent · server, the state as shape + word, the quote marked, the time", () => {
    const m = searchModel(world({ query: "key" }));
    const [w, d] = m.groups[0].rows;
    expect(w.kind).toBe("session");
    expect(w.ref).toBe("s/termhut/holder:wait");
    expect(w.title).toEqual([{ t: "term.hut", m: false }]);
    expect(w.muted).toBe("claude · studio");
    expect(w.state).toMatchObject({ kind: "waiting", word: "Waiting", glyph: "waiting" });
    expect(w.quote).toEqual([{ t: "Allow edit to ", m: false }, { t: "key", m: true }, { t: "Row.js?", m: false }]);
    expect(w.time).toBe("2m");
    expect(w.label).toBe("Session: claude in term.hut on studio, waiting on you: Allow edit to keyRow.js?");
    expect(d.state).toMatchObject({ kind: "done", word: "Done" });
    expect(d.time).toBe("2h");
  });

  test("sessions match on the project, agent, server and last line", () => {
    const hits = (q) => searchModel(world({ query: q })).groups.find((g) => g.id === "sessions")?.rows.map((r) => r.ref) ?? [];
    expect(hits("codex")).toEqual(["b/vtparse/holder:work"]);
    expect(hits("BOX")).toEqual(["b/vtparse/holder:work"]);
    expect(hits("term.hut")).toEqual(["s/termhut/holder:wait", "s/termhut/holder:done"]);
    expect(hits("advance")).toEqual(["b/vtparse/holder:work"]);
  });

  test("a project row: its name marked, Project · server · branch", () => {
    const m = searchModel(world({ query: "vtp" }));
    const r = m.groups.find((g) => g.id === "projects").rows[0];
    expect(r).toMatchObject({ kind: "project", id: "vtparse", meta: ["Project", "box", "perf/table"] });
    expect(r.title).toEqual([{ t: "vtp", m: true }, { t: "arse", m: false }]);
    expect(r.label).toBe("Project: vtparse on box, branch perf/table");
  });

  test("a command row: its words marked, its kind and what it's for", () => {
    const m = searchModel(world({ query: "key" }));
    const [a, b] = m.groups.find((g) => g.id === "commands").rows;
    expect(a).toMatchObject({ kind: "command", id: "keys", meta: ["Settings"] });
    expect(a.title).toEqual([{ t: "Customize ", m: false }, { t: "key", m: true }, { t: " rows", m: false }]);
    expect(b.meta).toEqual(["Settings", "to paste into authorized_keys"]);
    expect(b.label).toBe("Command: Copy this iPhone's key, Settings, to paste into authorized_keys");
  });

  test("a file row: its name marked, its folder and project; names that match come first", () => {
    const m = searchModel(world({ query: "key", scope: "files" }));
    const [a, b] = m.groups[0].rows;
    expect(a).toMatchObject({ kind: "file", project: "termhut", path: "ui/src/keyRow.js", dir: "ui/src", meta: ["ui/src", "term.hut"] });
    expect(a.title).toEqual([{ t: "key", m: true }, { t: "Row.js", m: false }]);
    expect(b.title).toEqual([{ t: "host", m: false }, { t: "key", m: true }, { t: ".rs", m: false }]);
    expect(a.label).toBe("File: keyRow.js in ui/src, term.hut");
    // A hit only in its folder: names that match go first.
    const f = searchModel(world({ query: "src", scope: "files", files: [
      { project: { id: "x", name: "x", server: "s" }, path: "src/main.rs" },
      { project: { id: "x", name: "x", server: "s" }, path: "src.txt" },
    ] }));
    expect(f.groups[0].rows.map((r) => r.path)).toEqual(["src.txt", "src/main.rs"]);
  });
});

describe("Return opens the first result (Q24: no Top hit row)", () => {
  test("the first row of the first group shown, in the scope", () => {
    expect(searchModel(world({ query: "key" })).first).toMatchObject({ kind: "session", ref: "s/termhut/holder:wait" });
    expect(searchModel(world({ query: "key", scope: "commands" })).first).toMatchObject({ kind: "command", id: "keys" });
    expect(searchModel(world({ query: "key", scope: "projects" })).first).toBe(null);
    expect(searchModel(world({ query: "" })).first).toBe(null);
    expect(firstResult(searchModel(world({ query: "key", scope: "files" })))).toMatchObject({ kind: "file", path: "ui/src/keyRow.js" });
  });
});

describe("no results: the reason", () => {
  test("search C: what was searched — the servers, the kinds, how many projects' files; pi named first as the reason", () => {
    const m = searchModel(world({ query: "deploy-staging", files: [] }));
    expect(m.groups).toEqual([]);
    expect(m.empty).toEqual({
      title: "No results for “deploy-staging”",
      searched: "Searched sessions, projects and commands on studio and box, and file names in 5 projects.",
      why: { lead: "pi is disconnected,", rest: " so its 2 projects weren't searched." },
      action: { label: "Reconnect pi", server: "pi" },
    });
  });

  test("an offline server comes first, before the ones that answered", () => {
    const r = emptyReason({ query: "x", servers: [
      { name: "studio", state: "connected", projects: 1 },
      { name: "nas", state: "connecting", projects: 1 },
      { name: "pi", state: "disconnected", projects: 3 },
    ] });
    expect(r.why).toEqual({ lead: "nas and pi aren't connected,", rest: " so their 4 projects weren't searched." });
    expect(r.action).toEqual({ label: "Reconnect nas", server: "nas" });
    expect(r.searched).toBe("Searched sessions, projects and commands on studio, and file names in 1 project.");
  });

  test("one server connecting: its own word", () => {
    const r = emptyReason({ query: "x", servers: [{ name: "studio", state: "connected", projects: 2 }, { name: "box", state: "reconnecting", projects: 1 }] });
    expect(r.why).toEqual({ lead: "box is still connecting,", rest: " so its 1 project wasn't searched." });
  });

  test("every server up: no reason to guess, no action", () => {
    const r = emptyReason({ query: "zzz", servers: SERVERS.slice(0, 2) });
    expect(r.why).toBe(null);
    expect(r.action).toBe(null);
  });

  test("no server up: commands only, and why", () => {
    const r = emptyReason({ query: "zzz", servers: [{ name: "pi", state: "disconnected", projects: 2 }] });
    expect(r.searched).toBe("Searched commands on this iPhone.");
    expect(r.why.lead).toBe("pi is disconnected,");
  });

  test("a scope says what it searched", () => {
    const s = (scope) => emptyReason({ query: "q", scope, servers: SERVERS }).searched;
    expect(s("sessions")).toBe("Searched sessions on studio and box.");
    expect(s("projects")).toBe("Searched projects on studio and box.");
    expect(s("files")).toBe("Searched file names in 5 projects.");
    expect(s("commands")).toBe("Searched commands on this iPhone.");
    // Commands are the phone's own: no server is the reason.
    expect(emptyReason({ query: "q", scope: "commands", servers: SERVERS }).why).toBe(null);
  });

  test("a scope with nothing while others have hits: the reason, for that scope", () => {
    const m = searchModel(world({ query: "key", scope: "projects" }));
    expect(m.empty.title).toBe("No projects match “key”");
    expect(m.empty.searched).toBe("Searched projects on studio and box.");
  });

  test("while files are still being searched, no verdict yet", () => {
    expect(searchModel(world({ query: "deploy-staging", files: [], pending: true })).empty).toBe(null);
  });

  test("names join as a person writes them", () => {
    expect(joinNames([])).toBe("");
    expect(joinNames(["a"])).toBe("a");
    expect(joinNames(["a", "b"])).toBe("a and b");
    expect(joinNames(["a", "b", "c"])).toBe("a, b and c");
  });
});

describe("marks", () => {
  test("the first match, any case; none without a query", () => {
    expect(marks("hostkey.rs", "KEY")).toEqual([{ t: "host", m: false }, { t: "key", m: true }, { t: ".rs", m: false }]);
    expect(marks("abc", "")).toEqual([{ t: "abc", m: false }]);
    expect(marks("abc", "z")).toEqual([{ t: "abc", m: false }]);
    expect(marks("", "z")).toEqual([]);
  });
});

describe("recents", () => {
  test("recent searches: newest first, no repeats (any case), at most RECENTS_MAX; blanks ignored", () => {
    expect(RECENTS_MAX).toBe(8);
    let r = addRecent([], "hostkey");
    r = addRecent(r, "mobileNav");
    r = addRecent(r, "cargo test");
    expect(r).toEqual(["cargo test", "mobileNav", "hostkey"]);
    expect(addRecent(r, " HostKey ")).toEqual(["HostKey", "cargo test", "mobileNav"]);
    expect(addRecent(r, "   ")).toEqual(r);
    expect(addRecent(null, "a")).toEqual(["a"]);
    let many = [];
    for (let i = 0; i < 12; i++) many = addRecent(many, `q${i}`);
    expect(many.length).toBe(RECENTS_MAX);
    expect(many[0]).toBe("q11");
  });

  test("recently opened: newest first, one per place, at most OPENED_MAX", () => {
    expect(OPENED_MAX).toBe(6);
    let o = addOpened([], { kind: "session", key: "s1" }, min(5));
    o = addOpened(o, { kind: "file", key: "termhut:ui/src/keyRow.js" }, min(3));
    o = addOpened(o, { kind: "session", key: "s1" }, min(1));
    expect(o).toEqual([{ kind: "session", key: "s1", at: min(1) }, { kind: "file", key: "termhut:ui/src/keyRow.js", at: min(3) }]);
    for (let i = 0; i < 10; i++) o = addOpened(o, { kind: "command", key: `c${i}` }, min(0));
    expect(o.length).toBe(OPENED_MAX);
  });

  test("search A's times: 2m, 1h, 3h, Yesterday", () => {
    expect([2, 60, 180, 26 * 60, 3 * 24 * 60].map((m) => openedAgo(min(m), NOW))).toEqual(["2m", "1h", "3h", "Yesterday", "3d"]);
    expect(openedAgo(min(0), NOW)).toBe("now");
  });

  test("recently opened rows: mixed kinds, each named in words, a session with its live state; gone places dropped", () => {
    const opened = [
      { kind: "session", key: "s/termhut/holder:wait", at: min(2) },
      { kind: "file", key: "termhut:ui/src/keyRow.js", at: min(60) },
      { kind: "project", key: "vtparse", at: min(180) },
      { kind: "command", key: "addServer", at: min(26 * 60) },
      { kind: "session", key: "gone/x/holder:y", at: min(1) },
      { kind: "project", key: "gone", at: min(1) },
    ];
    const rows = openedRows(opened, { sessions: SESSIONS, projects: [...PROJECTS], commands: COMMANDS, nowMs: NOW });
    expect(rows.map((r) => [r.kind, r.time])).toEqual([["session", "2m"], ["file", "1h"], ["project", "3h"], ["command", "Yesterday"]]);
    const [s, f, p, c] = rows;
    expect(s.state).toMatchObject({ kind: "waiting", word: "Waiting on you" });
    expect(s.meta).toEqual(["studio"]);
    expect(s.label).toBe("Session: claude in term.hut, waiting on you, studio");
    expect(f).toMatchObject({ title: [{ t: "keyRow.js", m: false }], meta: ["File", "ui/src", "term.hut"], project: "termhut", path: "ui/src/keyRow.js" });
    expect(p.meta).toEqual(["Project", "box", "perf/table"]);
    expect(c.meta).toEqual(["Command", "Settings"]);
  });
});
