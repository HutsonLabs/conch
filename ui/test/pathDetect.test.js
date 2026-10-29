import { test, expect } from "bun:test";
import { detectPaths, detectUrls, normalizePath, homeOf } from "../src/pathDetect.js";

const one = (text) => {
  const hits = detectPaths(text);
  expect(hits.length).toBe(1);
  return hits[0];
};

// --- compiler / runtime formats ---

test("rust: --> src/main.rs:2:5", () => {
  const h = one("  --> src/main.rs:2:5");
  expect(h.path).toBe("src/main.rs");
  expect(h.line).toBe(2);
  expect(h.col).toBe(5);
});

test("gcc: bare filename with line:col", () => {
  const h = one("main.c:12:31: error: expected ';'");
  expect(h.path).toBe("main.c");
  expect(h.line).toBe(12);
  expect(h.col).toBe(31);
});

test("node: absolute path in stack frame parens", () => {
  const h = one("    at doWork (/Users/x/app/lib/run.js:10:5)");
  expect(h.path).toBe("/Users/x/app/lib/run.js");
  expect(h.line).toBe(10);
  expect(h.col).toBe(5);
});

test("python: File \"…\", line N", () => {
  const h = one('  File "/Users/x/proj/app.py", line 12, in <module>');
  expect(h.path).toBe("/Users/x/proj/app.py");
  expect(h.line).toBe(12);
  expect(h.col).toBe(null);
});

test("python path is not double-reported by the generic matcher", () => {
  const hits = detectPaths('  File "src/app.py", line 3');
  expect(hits.length).toBe(1);
  expect(hits[0].line).toBe(3);
});

// --- path shapes ---

test("home path", () => {
  const h = one("cat ~/notes/todo.md");
  expect(h.path).toBe("~/notes/todo.md");
  expect(h.line).toBe(null);
});

test("dot-relative paths", () => {
  expect(one("vi ./x").path).toBe("./x");
  expect(one("vi ../lib/util.js").path).toBe("../lib/util.js");
});

test("plain relative with slash, no suffix", () => {
  const h = one("modified: ui/src/editor.js");
  expect(h.path).toBe("ui/src/editor.js");
  expect(h.line).toBe(null);
  expect(h.col).toBe(null);
});

test("line without col", () => {
  const h = one("panic at src/lib.rs:42");
  expect(h.path).toBe("src/lib.rs");
  expect(h.line).toBe(42);
  expect(h.col).toBe(null);
});

test("start/end cover the whole token including suffix", () => {
  const text = "  --> src/main.rs:2:5";
  const h = one(text);
  expect(text.slice(h.start, h.end)).toBe("src/main.rs:2:5");
});

test("sentence-final dot is not part of the name", () => {
  const h = one("see src/foo.rs.");
  expect(h.path).toBe("src/foo.rs");
});

test("multiple candidates on one line, in order", () => {
  const hits = detectPaths("cp src/a.rs src/b.rs");
  expect(hits.map((h) => h.path)).toEqual(["src/a.rs", "src/b.rs"]);
});

// --- exclusions ---

test("urls are left alone", () => {
  expect(detectPaths("open https://example.com/a/b.rs:3 now")).toEqual([]);
  expect(detectPaths("fetch file:///Users/x/a.txt")).toEqual([]);
});

test("lone and dotted numbers are not paths", () => {
  expect(detectPaths("exit code 1")).toEqual([]);
  expect(detectPaths("pi is 3.14, version 1.2.3")).toEqual([]);
  expect(detectPaths("listening on 127.0.0.1:8080")).toEqual([]);
  expect(detectPaths("at 10:30:00")).toEqual([]);
});

test("plain prose has no matches", () => {
  expect(detectPaths("all 12 tests passed in 0.4s")).toEqual([]);
});

test("empty and oversized input", () => {
  expect(detectPaths("")).toEqual([]);
  expect(detectPaths("x".repeat(5000))).toEqual([]);
});

// --- helpers ---

test("normalizePath collapses . and ..", () => {
  expect(normalizePath("/a/b/./c")).toBe("/a/b/c");
  expect(normalizePath("/a/b/../c")).toBe("/a/c");
  expect(normalizePath("/a//b")).toBe("/a/b");
});

test("homeOf recognizes mac, linux and root homes", () => {
  expect(homeOf("/Users/hutson/repos/x")).toBe("/Users/hutson");
  expect(homeOf("/home/deploy/app")).toBe("/home/deploy");
  expect(homeOf("/root/app")).toBe("/root");
  expect(homeOf("/opt/thing")).toBe(null);
  expect(homeOf(null)).toBe(null);
});

// --- detectUrls (hint mode's URL matcher) ---

test("detectUrls: any scheme, trimmed of trailing punctuation and unopened brackets", () => {
  expect(detectUrls("see https://x.io/a, and (ssh://h/b).")).toEqual([
    { url: "https://x.io/a", start: 4, end: 18 },
    { url: "ssh://h/b", start: 25, end: 34 },
  ]);
  expect(detectUrls("https://en.wikipedia.org/wiki/Foo_(bar)")[0].url).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
});
