// Pins the find bar's query compilation (ui/src/findQuery.js) — the semantics
// the chat backend searches with, and the validity gate the bar runs before
// asking either backend to search.
import { test, expect } from "bun:test";
import { escapeRegex, buildFindQuery } from "../src/findQuery.js";

// The compiled query carries "g" (the chat walk exec-iterates it), which makes
// bare re.test() stateful across calls — reset before each probe.
function hit(re, s) {
  re.lastIndex = 0;
  return re.test(s);
}

// --- escapeRegex ---

test("escapeRegex neutralizes every regex metacharacter", () => {
  const raw = ".*+?^${}()|[]\\";
  const re = new RegExp(escapeRegex(raw));
  expect(hit(re, raw)).toBe(true);
  expect(hit(re, "anything-else")).toBe(false);
});

test("escapeRegex leaves plain text alone", () => {
  expect(escapeRegex("hello world_42")).toBe("hello world_42");
});

// --- literal mode (regex off) ---

test("default: literal, case-insensitive, substring", () => {
  const re = buildFindQuery("Err");
  expect(hit(re, "stderr line")).toBe(true);
  expect(hit(re, "ERROR")).toBe(true);
  expect(re.flags).toContain("g");
  expect(re.flags).toContain("i");
});

test("literal mode does not interpret metacharacters", () => {
  const re = buildFindQuery("a.b");
  expect(hit(re, "a.b")).toBe(true);
  expect(hit(re, "axb")).toBe(false);
});

test("caseSensitive drops the i flag", () => {
  const re = buildFindQuery("Err", { caseSensitive: true });
  expect(re.flags).not.toContain("i");
  expect(hit(re, "Err")).toBe(true);
  expect(hit(re, "err")).toBe(false);
});

// --- whole word ---

test("wholeWord matches only at word boundaries", () => {
  const re = buildFindQuery("cat", { wholeWord: true });
  expect(hit(re, "a cat sat")).toBe(true);
  expect(hit(re, "concatenate")).toBe(false);
});

test("wholeWord + regex binds \\b to the whole alternation", () => {
  const re = buildFindQuery("foo|bar", { regex: true, wholeWord: true });
  expect(hit(re, "a bar b")).toBe(true);
  expect(hit(re, "foobar")).toBe(false); // \bfoo|bar\b would have matched
  expect(hit(re, "rebar")).toBe(false);
});

test("wholeWord on an escaped literal with punctuation still compiles", () => {
  const re = buildFindQuery("f(x)", { wholeWord: true });
  expect(re).not.toBeNull();
  expect(hit(re, "call f(x) now")).toBe(true);
});

// --- regex mode ---

test("regex mode interprets the pattern", () => {
  const re = buildFindQuery("colou?r", { regex: true });
  expect(hit(re, "color")).toBe(true);
  expect(hit(re, "colour")).toBe(true);
  expect(hit(re, "colur")).toBe(false);
});

test("regex mode is case-insensitive unless asked otherwise", () => {
  expect(hit(buildFindQuery("abc", { regex: true }), "ABC")).toBe(true);
  expect(hit(buildFindQuery("abc", { regex: true, caseSensitive: true }), "ABC")).toBe(false);
});

// --- the null cases: never throw ---

test("empty query returns null", () => {
  expect(buildFindQuery("")).toBeNull();
  expect(buildFindQuery("", { regex: true })).toBeNull();
});

test("invalid regex returns null instead of throwing", () => {
  expect(buildFindQuery("([", { regex: true })).toBeNull();
  expect(buildFindQuery("a{2,1}", { regex: true })).toBeNull();
  expect(buildFindQuery("(?<", { regex: true, wholeWord: true })).toBeNull();
});

test("the same broken pattern is a fine literal when regex is off", () => {
  const re = buildFindQuery("([");
  expect(re).not.toBeNull();
  expect(hit(re, "x ([ y")).toBe(true);
});

// --- global flag / statefulness, since the chat walk uses exec ---

test("compiled query carries g for exec iteration", () => {
  const re = buildFindQuery("a", {});
  const hits = [...("banana".matchAll(re))];
  expect(hits.length).toBe(3);
});
