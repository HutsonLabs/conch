// Pins the chat → editor link rules (ui/src/chatRefs.js, #7): which strings
// in a transcript are file references, how the extension's own link forms
// parse, and what a relative one resolves against.
//
// Only the pure half is exercised — the DOM half (linkifyPaths, the delegated
// click) needs a document, and the decisions worth protecting are all here.
import { test, expect } from "bun:test";
import {
  looksLikeFileRef,
  parseFileHref,
  pathCandidates,
  toolRunRef,
  proseRefs,
} from "../src/chatRefs.js";

// --- What counts as a path in prose ----------------------------------------

test("rooted paths always qualify", () => {
  expect(looksLikeFileRef("/etc/hosts")).toBe(true);
  expect(looksLikeFileRef("./scripts/run")).toBe(true);
  expect(looksLikeFileRef("../sibling/x")).toBe(true);
  expect(looksLikeFileRef("~/notes")).toBe(true);
});

test("a relative path needs a real-looking extension", () => {
  expect(looksLikeFileRef("ui/src/editor.js")).toBe(true);
  expect(looksLikeFileRef("Cargo.toml")).toBe(true);
  expect(looksLikeFileRef("src/utils")).toBe(false); // a folder, not a file
});

test("prose that merely contains a slash is not a link", () => {
  expect(looksLikeFileRef("and/or")).toBe(false);
  expect(looksLikeFileRef("read/write")).toBe(false);
});

test("proseRefs finds the paths a reply actually names, and nothing else", () => {
  const refs = proseRefs("I changed ui/src/editor.js:2197 and/or the tests in ui/test.");
  expect(refs.map((r) => r.path)).toEqual(["ui/src/editor.js"]);
  expect(refs[0].line).toBe(2197);
});

test("a version number in prose is never a file", () => {
  expect(proseRefs("bumped to 2.1.232 today")).toEqual([]);
});

// --- Link targets ----------------------------------------------------------

test("the extension's own code-reference forms parse", () => {
  // What the bundled system prompt teaches the model to write.
  expect(parseFileHref("ui/src/editor.js#L42"))
    .toEqual({ path: "ui/src/editor.js", line: 42, col: null, endLine: null });
  expect(parseFileHref("ui/src/editor.js#L42-L51"))
    .toEqual({ path: "ui/src/editor.js", line: 42, col: null, endLine: 51 });
});

test("the mention form's single-L range parses too", () => {
  expect(parseFileHref("ui/src/editor.js#L12-40")?.endLine).toBe(40);
});

test("a plain colon suffix parses (the model forgetting the convention)", () => {
  expect(parseFileHref("src/main.rs:12:5"))
    .toEqual({ path: "src/main.rs", line: 12, col: 5, endLine: null });
});

test("external and in-page targets are not ours", () => {
  expect(parseFileHref("https://example.com/x.js")).toBeNull();
  expect(parseFileHref("http://x/y.js#L4")).toBeNull();
  expect(parseFileHref("mailto:a@b.com")).toBeNull();
  expect(parseFileHref("file:///tmp/x.js")).toBeNull();
  expect(parseFileHref("#section")).toBeNull();
  expect(parseFileHref("")).toBeNull();
});

test("a folder link is not a file link", () => {
  expect(parseFileHref("src/utils/")).toBeNull();
});

// --- Resolution ------------------------------------------------------------

test("relative targets resolve against the workspace root", () => {
  expect(pathCandidates("ui/src/x.js", "/Users/h/repo")).toEqual(["/Users/h/repo/ui/src/x.js"]);
  expect(pathCandidates("./ui/x.js", "/Users/h/repo")).toEqual(["/Users/h/repo/ui/x.js"]);
});

test("absolute targets resolve to themselves, normalised", () => {
  expect(pathCandidates("/a/b/../c.js", "/Users/h/repo")).toEqual(["/a/c.js"]);
});

test("a tilde resolves against the home the root implies — remote roots too", () => {
  expect(pathCandidates("~/x.js", "/Users/h/repo")).toEqual(["/Users/h/x.js"]);
  expect(pathCandidates("~/x.js", "/home/deploy/app")).toEqual(["/home/deploy/x.js"]);
});

test("with no workspace root a relative path anchors to nothing", () => {
  expect(pathCandidates("ui/x.js", null)).toEqual([]);
  expect(pathCandidates("~/x.js", null)).toEqual([]);
});

// --- Tool rows -------------------------------------------------------------

test("an edit run's recorded path wins outright", () => {
  expect(toolRunRef({ tool: "Edit", path: "/a/b.js", hint: "/a/b.js" }))
    .toEqual({ path: "/a/b.js", line: null, col: null });
});

test("a file tool with no recorded path falls back to its hint", () => {
  expect(toolRunRef({ tool: "Read", hint: "ui/src/editor.js" })?.path)
    .toBe("ui/src/editor.js");
});

test("a hint that is not a file is never treated as one", () => {
  // The row's hint for these is a command / a pattern / a URL.
  expect(toolRunRef({ tool: "Bash", hint: "npm test" })).toBeNull();
  expect(toolRunRef({ tool: "Grep", hint: "src/foo.js" })).toBeNull();
  expect(toolRunRef({ tool: "Read", hint: "some prose" })).toBeNull();
  expect(toolRunRef({})).toBeNull();
});
