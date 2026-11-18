// Pins ui/src/hostPaths.js: path containment (the piece everything else
// rests on), the same-filesystem guard that keeps two machines' identical
// paths apart, and how a path is rendered for a human.
import { test, expect } from "bun:test";
import {
  hostKey,
  sameHost,
  normDir,
  isUnder,
  displayPath,
  serverLabel,
  LOCAL_HOST,
} from "../src/hostPaths.js";

test("a place reads as its name on this device, else its host, else this machine's label", () => {
  const box = { host: "box", user: "dev", port: 2222 };
  const names = { "dev@box:2222": "Build box", local: "Studio" };
  expect(serverLabel(box, names)).toBe("Build box");
  expect(serverLabel(box)).toBe("box");
  // Keyed by the whole address: the same machine by another way in is unnamed.
  expect(serverLabel({ host: "box", user: "dev" }, names)).toBe("box");
  expect(serverLabel(null, names, "This Mac")).toBe("Studio");
  expect(serverLabel(null, {}, "This Mac")).toBe("This Mac");
  expect(serverLabel(undefined, null, "Local")).toBe("Local");
});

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
