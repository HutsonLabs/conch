// Pins the shared context bar's pure half (ui/src/contextDrift.js): path
// containment (the piece everything else rests on), the same-filesystem guard,
// the shell-host guard, and which divergences earn an item at all.
import { test, expect } from "bun:test";
import {
  hostKey,
  sameHost,
  normDir,
  isUnder,
  displayPath,
  baseName,
  shellQuote,
  cdCommand,
  shellComparable,
  anchorFor,
  contextLabel,
  detectDrift,
  driftSummary,
  shouldAutoShow,
  LOCAL_HOST,
} from "../src/contextDrift.js";

const HOME = "/Users/dev";
const ROOT = "/Users/dev/repos/app";
const SSH = { host: "box", user: "dev", port: 22 };

// --- Path containment ------------------------------------------------------

test("normDir makes one canonical form: trailing slashes, dots, ~", () => {
  expect(normDir("/a/b/")).toBe("/a/b");
  expect(normDir("/a/b///")).toBe("/a/b");
  expect(normDir("/a/./b")).toBe("/a/b");
  expect(normDir("/a/b/../c")).toBe("/a/c");
  expect(normDir("~/repos/app", HOME)).toBe("/Users/dev/repos/app");
  expect(normDir("~", HOME)).toBe("/Users/dev");
  expect(normDir("/")).toBe("/");
  expect(normDir("")).toBe("");
  expect(normDir(null)).toBe("");
});

test("a ~ with no home to expand against stays literal (and never matches)", () => {
  expect(normDir("~/x")).toBe("~/x");
  expect(isUnder("~/x", "/Users/dev")).toBe(false);
});

test("containment includes the root itself and requires a path boundary", () => {
  expect(isUnder(ROOT, ROOT)).toBe(true);
  expect(isUnder(ROOT + "/src/main.js", ROOT)).toBe(true);
  expect(isUnder(ROOT + "/", ROOT + "///")).toBe(true);
});

test("a sibling sharing a prefix is NOT inside — the whole reason this isn't startsWith", () => {
  expect(isUnder("/a/foobar", "/a/foo")).toBe(false);
  expect(isUnder("/a/foobar/x", "/a/foo")).toBe(false);
  expect(isUnder("/a/foo", "/a/foobar")).toBe(false);
  expect(isUnder("/Users/dev/repos/app2/x", ROOT)).toBe(false);
});

test("the parent direction is not containment", () => {
  expect(isUnder("/Users/dev", ROOT)).toBe(false);
});

test("everything absolute is under /", () => {
  expect(isUnder("/anything/at/all", "/")).toBe(true);
  expect(isUnder("/", "/")).toBe(true);
});

test("~ expands on both sides before comparing", () => {
  expect(isUnder("~/repos/app/src/x.js", "~/repos/app", HOME)).toBe(true);
  expect(isUnder("~/other", ROOT, HOME)).toBe(false);
});

test("relative or empty paths are never contained", () => {
  expect(isUnder("src/x.js", ROOT)).toBe(false);
  expect(isUnder("", ROOT)).toBe(false);
  expect(isUnder(ROOT, "")).toBe(false);
  expect(isUnder(null, null)).toBe(false);
});

test("macOS /private aliasing is folded, so a shell in /private/var reads as /var", () => {
  expect(normDir("/private/var/folders/x")).toBe("/var/folders/x");
  expect(normDir("/private/tmp")).toBe("/tmp");
  expect(isUnder("/private/var/folders/zz/t", "/var/folders/zz")).toBe(true);
  expect(isUnder("/tmp/build", "/private/tmp")).toBe(true);
  // …but only for the three aliased roots, and only on a segment boundary.
  expect(normDir("/private/variable")).toBe("/private/variable");
  expect(normDir("/private/home/x")).toBe("/private/home/x");
});

test("symlinks are NOT resolved — a lexical test is all the UI has", () => {
  // Documented consequence: a path that resolves inside the root but is
  // spelled through a link outside it reads as outside. The cwd check is the
  // only one that can type anything, and even then only on a click.
  expect(isUnder("/Users/dev/link-to-app/src/x.js", ROOT)).toBe(false);
});

// --- Labels ----------------------------------------------------------------

test("displayPath prefers workspace-relative, then home-relative, then absolute", () => {
  expect(displayPath(ROOT + "/src/x.js", { root: ROOT, home: HOME })).toBe("src/x.js");
  expect(displayPath(ROOT, { root: ROOT, home: HOME })).toBe(".");
  expect(displayPath("/Users/dev/other/y.js", { root: ROOT, home: HOME })).toBe("~/other/y.js");
  expect(displayPath("/opt/thing", { root: ROOT, home: HOME })).toBe("/opt/thing");
  expect(displayPath("", { root: ROOT })).toBe("");
});

test("baseName is the last segment, trailing slashes and all", () => {
  expect(baseName("/a/b/c")).toBe("c");
  expect(baseName("/a/b/c/")).toBe("c");
  expect(baseName("/")).toBe("/");
});

test("the cd command single-quotes, so spaces and quotes survive", () => {
  expect(cdCommand("/a/b")).toBe("cd '/a/b'");
  expect(cdCommand("/a/my dir")).toBe("cd '/a/my dir'");
  expect(shellQuote("/a/it's")).toBe(`'/a/it'\\''s'`);
  expect(shellQuote("/a/$(rm -rf ~)")).toBe("'/a/$(rm -rf ~)'");
});

test("contextLabel reuses the ring's percent, with /context's exact header beside it", () => {
  expect(contextLabel({ pct: 33.6 })).toBe("34%");
  expect(contextLabel({ pct: 33.6, head: { used: "67k", limit: "200k", pct: 33 } }))
    .toBe("34% · 67k/200k");
  expect(contextLabel({ head: { used: "67k", limit: "200k", pct: 33 } })).toBe("33% · 67k/200k");
  expect(contextLabel({})).toBeNull();
  expect(contextLabel()).toBeNull();
});

// --- Host keys -------------------------------------------------------------

test("host keys separate machines, and a local one is its own key", () => {
  expect(hostKey(null)).toBe(LOCAL_HOST);
  expect(hostKey(SSH)).toBe("dev@box:22");
  expect(hostKey({ host: "box" })).toBe("@box:0");
  expect(sameHost(null, null)).toBe(true);
  expect(sameHost(null, SSH)).toBe(false);
  expect(sameHost(SSH, { ...SSH })).toBe(true);
  expect(sameHost(SSH, { ...SSH, port: 2222 })).toBe(false);
});

test("the shell's OSC 7 host only blocks a comparison when it disagrees", () => {
  expect(shellComparable({ reportedHost: "mac", baselineHost: "mac" })).toBe(true);
  expect(shellComparable({ reportedHost: "box", baselineHost: "mac" })).toBe(false);
  expect(shellComparable({ reportedHost: "", baselineHost: "mac" })).toBe(true);
  expect(shellComparable({ reportedHost: "mac", baselineHost: "" })).toBe(true);
  expect(shellComparable()).toBe(true);
});

// --- Drift -----------------------------------------------------------------

const anchor = { path: ROOT, connection: null };
const base = { anchor, home: HOME, anchors: [{ id: "a1", path: ROOT, connection: null }] };
const kinds = (items) => items.map((i) => i.kind);

test("everything in agreement produces nothing at all", () => {
  const items = detectDrift({
    ...base,
    shell: { path: ROOT + "/src", connection: null },
    editor: { path: ROOT + "/src/x.js", connection: null },
    git: { branch: "main", startBranch: "main" },
  });
  expect(items).toEqual([]);
  expect(driftSummary(items)).toBe("");
  expect(shouldAutoShow(items)).toBe(false);
});

test("with nothing anchored there is no 'should' to have drifted from", () => {
  expect(detectDrift({ shell: { path: "/elsewhere" }, home: HOME })).toEqual([]);
  expect(detectDrift({})).toEqual([]);
});

test("a shell outside the workspace offers the cd as its primary action", () => {
  const items = detectDrift({ ...base, shell: { path: "/Users/dev/other", connection: null } });
  expect(kinds(items)).toEqual(["shell-cwd"]);
  expect(items[0].severity).toBe("warn");
  expect(items[0].detail).toBe("~/other");
  expect(items[0].actions.map((a) => a.id)).toEqual(["cd-anchor"]);
  expect(items[0].actions[0].primary).toBe(true);
  expect(shouldAutoShow(items)).toBe(true);
});

test("switching workspace is offered only when an anchor for that directory exists", () => {
  const other = { id: "a2", path: "/Users/dev/other", connection: null };
  const items = detectDrift({
    ...base,
    anchors: [...base.anchors, other],
    shell: { path: "/Users/dev/other/sub", connection: null },
  });
  expect(items[0].actions.map((a) => a.id)).toEqual(["cd-anchor", "switch-anchor"]);
  expect(items[0].actions[1].anchorId).toBe("a2");
});

test("the deepest containing anchor wins, so a worktree beats its repo", () => {
  const repo = { id: "r", path: ROOT, connection: null };
  const wt = { id: "w", path: ROOT + "/.claude/worktrees/x", connection: null };
  expect(anchorFor(ROOT + "/.claude/worktrees/x/src/a.js", [repo, wt], null).id).toBe("w");
  expect(anchorFor(ROOT + "/src/a.js", [repo, wt], null).id).toBe("r");
  expect(anchorFor("/elsewhere", [repo, wt], null)).toBeNull();
});

test("an anchor on another host never explains a path here", () => {
  const remote = { id: "r2", path: "/srv/app", connection: SSH };
  expect(anchorFor("/srv/app/x", [remote], null)).toBeNull();
  expect(anchorFor("/srv/app/x", [remote], SSH).id).toBe("r2");
});

test("a shell on another machine is not drift — it is another machine", () => {
  // Remote workspace, local shell path: no comparison is possible.
  const items = detectDrift({
    ...base,
    anchor: { path: "/srv/app", connection: SSH },
    anchors: [{ id: "a1", path: "/srv/app", connection: SSH }],
    shell: { path: "/Users/dev/other", connection: null },
    editor: { path: "/Users/dev/other/x.js", connection: null },
  });
  expect(items).toEqual([]);
});

test("a shell that ssh'd somewhere else reports another host — and is left alone", () => {
  const items = detectDrift({
    ...base,
    shell: { path: "/home/dev/thing", connection: null, host: "box", baselineHost: "mac" },
  });
  expect(items).toEqual([]);
});

test("the same host reporting an outside path still drifts", () => {
  const items = detectDrift({
    ...base,
    shell: { path: "/Users/dev/other", connection: null, host: "mac", baselineHost: "mac" },
  });
  expect(kinds(items)).toEqual(["shell-cwd"]);
});

test("an unknown cwd is not drift", () => {
  expect(detectDrift({ ...base, shell: { path: "", connection: null } })).toEqual([]);
  expect(detectDrift({ ...base, shell: null })).toEqual([]);
});

test("an editor file outside the root drifts, with no action when nothing explains it", () => {
  const items = detectDrift({ ...base, editor: { path: "/opt/other/x.js", connection: null } });
  expect(kinds(items)).toEqual(["editor-file"]);
  expect(items[0].actions).toEqual([]);
  expect(items[0].detail).toBe("/opt/other/x.js");
});

test("an editor file on another host is two machines, not drift", () => {
  const items = detectDrift({ ...base, editor: { path: "/srv/app/x.js", connection: SSH } });
  expect(items).toEqual([]);
});

test("a branch change is reported once a baseline exists, and offers only an ack", () => {
  expect(detectDrift({ ...base, git: { branch: "feat", startBranch: "main" } })).toMatchObject([
    { kind: "branch", severity: "info", detail: "main → feat" },
  ]);
  // No baseline (a fresh conversation, or a repo-less folder): nothing to say.
  expect(detectDrift({ ...base, git: { branch: "feat", startBranch: null } })).toEqual([]);
  expect(detectDrift({ ...base, git: { branch: null, startBranch: "main" } })).toEqual([]);
});

test("a branch note alone never opens the bar by itself", () => {
  const items = detectDrift({ ...base, git: { branch: "feat", startBranch: "main" } });
  expect(items[0].actions.map((a) => a.id)).toEqual(["accept-branch"]);
  expect(shouldAutoShow(items)).toBe(false);
  expect(driftSummary(items)).toBe("Branch changed since this conversation started");
});

test("several divergences are ordered shell, file, branch — and summarised as a count", () => {
  const items = detectDrift({
    ...base,
    shell: { path: "/Users/dev/other", connection: null },
    editor: { path: "/opt/x.js", connection: null },
    git: { branch: "feat", startBranch: "main" },
  });
  expect(kinds(items)).toEqual(["shell-cwd", "editor-file", "branch"]);
  expect(driftSummary(items)).toBe("3 things have drifted apart");
  expect(shouldAutoShow(items)).toBe(true);
});
