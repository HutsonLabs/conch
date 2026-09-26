// Remote servers (ui/src/servers.js): the switcher's server groups and the
// open-folder picker's path handling.
import { test, expect } from "bun:test";
import {
  serverGroups,
  expandHome,
  tildePath,
  splitTyped,
  matchDirs,
  discoveryPlan,
} from "../src/servers.js";

const BOX = { host: "box", user: "dev" };
const CI = { host: "ci", port: 2222 };

test("saved servers lead, in order, and list their top-level projects", () => {
  const anchors = [
    { id: "l", path: "/Users/me/x" },
    { id: "c1", path: "/home/ci/a", connection: CI },
    { id: "b1", path: "/home/dev/app", connection: BOX },
    { id: "b1w", path: "/home/dev/app/.claude/worktrees/w", connection: BOX, parentId: "b1" },
  ];
  const groups = serverGroups([BOX, CI], anchors);
  expect(groups.map((g) => g.key)).toEqual(["dev@box:0", "@ci:2222"]);
  expect(groups[0].projects.map((a) => a.id)).toEqual(["b1"]);
  expect(groups[1].projects.map((a) => a.id)).toEqual(["c1"]);
});

test("a server only a project names still gets a group, after the saved ones", () => {
  const groups = serverGroups([CI], [{ id: "b1", path: "/p", connection: { ...BOX, port: 0 } }]);
  expect(groups.map((g) => g.key)).toEqual(["@ci:2222", "dev@box:0"]);
});

test("a saved server with no projects is still listed; a missing list is none", () => {
  expect(serverGroups([BOX], [])).toEqual([{ key: "dev@box:0", conn: BOX, projects: [] }]);
  expect(serverGroups(undefined, [])).toEqual([]);
});

test("~ expands against the server's home, and home reads back as ~", () => {
  expect(expandHome("~", "/home/dev")).toBe("/home/dev");
  expect(expandHome("~/code", "/home/dev/")).toBe("/home/dev/code");
  expect(expandHome("/srv", "/home/dev")).toBe("/srv");
  expect(tildePath("/home/dev/code/app", "/home/dev")).toBe("~/code/app");
  expect(tildePath("/home/dev", "/home/dev")).toBe("~");
  expect(tildePath("/home/devops", "/home/dev")).toBe("/home/devops");
  expect(tildePath("/srv", "/")).toBe("/srv");
});

test("what's typed splits into the directory to list and the name being typed", () => {
  const H = "/home/dev";
  expect(splitTyped("~/code/te", H)).toEqual({ dir: "/home/dev/code", prefix: "te" });
  expect(splitTyped("~/code/", H)).toEqual({ dir: "/home/dev/code", prefix: "" });
  expect(splitTyped("", H)).toEqual({ dir: "/home/dev", prefix: "" });
  expect(splitTyped("/", H)).toEqual({ dir: "/", prefix: "" });
  expect(splitTyped("/sr", H)).toEqual({ dir: "/", prefix: "sr" });
  expect(splitTyped("code/a", H)).toEqual({ dir: "/home/dev/code", prefix: "a" });
});

test("directory matches: prefix first, then contains; files and hidden folders left out", () => {
  const entries = [
    { name: "notes", isDir: true },
    { name: "term.hut", isDir: true },
    { name: "zed-term", isDir: true },
    { name: "term.txt", isDir: false },
    { name: ".terminfo", isDir: true },
  ];
  expect(matchDirs(entries, "TERM")).toEqual(["term.hut", "zed-term"]);
  expect(matchDirs(entries, "")).toEqual(["notes", "term.hut", "zed-term"]);
  expect(matchDirs(entries, ".t")).toEqual([".terminfo"]);
});

test("discovery looks at home's folders and one level into checkout roots", () => {
  const plan = discoveryPlan("/home/dev/", [
    { name: "code", isDir: true },
    { name: "notes", isDir: true },
    { name: ".cache", isDir: true },
    { name: "src", isDir: true },
    { name: "README", isDir: false },
  ]);
  expect(plan).toEqual({ roots: ["/home/dev/code", "/home/dev/src"], direct: ["/home/dev/notes"] });
});
