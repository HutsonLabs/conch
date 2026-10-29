// Terminal hint mode (ui/src/termHints.js, #26): ⌘⇧J labels every link,
// path, git hash and IP on screen with a one- or two-letter code, and typing
// the code acts on it — open by default, copy with ⇧ on the last key, or
// paste into the prompt.
//
// Pinned here: the matchers over sample lines (paths are pathDetect.js's,
// URLs its URL scanner — this module adds hashes and IPs and decides
// overlaps), the labels (shortest unique, home row first, prefix-free), and
// how a key sequence resolves to an action. The overlay itself is
// termHintsUi.js and has no logic worth a DOM.
import { test, expect } from "bun:test";
import {
  ALPHABET, matchLine, makeLabels, labelTargets, hintKey, actionFor,
} from "../src/termHints.js";

const kinds = (text, osc) => matchLine(text, osc).map((t) => [t.kind, t.text]);

// --- matchers ---

test("url: trailing sentence punctuation and a wrapping paren are not part of it", () => {
  expect(kinds("see https://example.com/a?b=1.")).toEqual([["url", "https://example.com/a?b=1"]]);
  expect(kinds("(docs: https://x.io/y)")).toEqual([["url", "https://x.io/y"]]);
});

test("url: balanced parens inside stay (wikipedia)", () => {
  expect(kinds("https://en.wikipedia.org/wiki/Foo_(bar), next")).toEqual([
    ["url", "https://en.wikipedia.org/wiki/Foo_(bar)"],
  ]);
});

test("url: start/end index the matched text", () => {
  const line = "open http://localhost:3000/ now";
  const [t] = matchLine(line);
  expect(line.slice(t.start, t.end)).toBe(t.text);
});

test("path: compiler location keeps its line and column", () => {
  const [t] = matchLine("  --> src/main.rs:2:5");
  expect(t).toMatchObject({ kind: "path", text: "src/main.rs:2:5", path: "src/main.rs", line: 2, col: 5 });
});

test("path: python traceback", () => {
  const [t] = matchLine('  File "/Users/x/app.py", line 12, in <module>');
  expect(t).toMatchObject({ kind: "path", path: "/Users/x/app.py", line: 12 });
});

test("path inside a url is the url's", () => {
  expect(kinds("https://github.com/a/b/blob/main/src/x.rs")).toEqual([
    ["url", "https://github.com/a/b/blob/main/src/x.rs"],
  ]);
});

test("git hash: 7–40 hex with a digit and a letter", () => {
  expect(kinds("1cf55d5 scripts/check.sh: install")).toEqual([
    ["hash", "1cf55d5"],
    ["path", "scripts/check.sh"],
  ]);
  const full = "9dd8aaf1c0ffee0123456789abcdef0123456789";
  expect(kinds(`commit ${full}`)).toEqual([["hash", full]]);
});

test("git hash: not a number, a word, a too-long run, or too short", () => {
  expect(kinds("took 1234567 ms")).toEqual([]);
  expect(kinds("the decade effaced")).toEqual([]);
  expect(kinds("a".repeat(20) + "1".repeat(21))).toEqual([]);
  expect(kinds("ab12cd")).toEqual([]);
  expect(kinds("x1cf55d5")).toEqual([]); // glued to a word
});

test("ipv4, with an optional port", () => {
  expect(kinds("listening on 10.1.2.5:8080")).toEqual([["ip", "10.1.2.5:8080"]]);
  expect(kinds("ping 192.168.0.1.")).toEqual([["ip", "192.168.0.1"]]);
});

test("ipv4: out-of-range octets and longer dotted runs are not addresses", () => {
  expect(kinds("999.1.1.1")).toEqual([]);
  expect(kinds("version 1.2.3.4.5")).toEqual([]);
  expect(kinds("v1.2.3")).toEqual([]);
});

test("ipv6: compressed and full forms", () => {
  expect(kinds("bound to ::1 ok")).toEqual([["ip", "::1"]]);
  expect(kinds("addr fe80::1ff:fe23:4567:890a")).toEqual([["ip", "fe80::1ff:fe23:4567:890a"]]);
  expect(kinds("2001:db8:0:0:0:0:2:1")).toEqual([["ip", "2001:db8:0:0:0:0:2:1"]]);
});

test("ipv6: times, MACs and C++ scopes are not addresses", () => {
  expect(kinds("at 12:34:56")).toEqual([]);
  expect(kinds("aa:bb:cc:dd:ee:ff")).toEqual([]);
  expect(kinds("std::vector<int>")).toEqual([]);
});

test("OSC 8: the hyperlinked cells are one url target carrying the uri", () => {
  const line = "see the docs here for more";
  const osc = [{ start: 8, end: 17, uri: "https://example.com/docs" }];
  const ts = matchLine(line, osc);
  expect(ts).toEqual([{ kind: "url", start: 8, end: 17, text: "https://example.com/docs" }]);
});

test("OSC 8 beats a url printed in its own text", () => {
  const line = "→ https://short.ly/x";
  const osc = [{ start: 2, end: line.length, uri: "https://example.com/long/target" }];
  expect(kinds(line, osc)).toEqual([["url", "https://example.com/long/target"]]);
});

test("targets come back in text order", () => {
  const ts = matchLine("::1 then https://a.io then 1cf55d5");
  expect(ts.map((t) => t.kind)).toEqual(["ip", "url", "hash"]);
});

// --- labels ---

test("alphabet starts on the home row", () => {
  expect(ALPHABET.slice(0, 9)).toBe("asdfghjkl");
  expect(new Set(ALPHABET).size).toBe(ALPHABET.length);
});

test("few targets: single letters, home row first", () => {
  expect(makeLabels(3)).toEqual(["a", "s", "d"]);
  expect(makeLabels(0)).toEqual([]);
  expect(makeLabels(ALPHABET.length)).toEqual([...ALPHABET]);
});

const prefixFree = (ls) =>
  ls.every((a, i) => ls.every((b, j) => i === j || !b.startsWith(a)));

test("more targets than letters: as many singles as fit, the rest two letters, prefix-free", () => {
  const k = ALPHABET.length;
  for (const n of [k + 1, 40, 100, k * k]) {
    const ls = makeLabels(n);
    expect(ls.length).toBe(n);
    expect(new Set(ls).size).toBe(n);
    expect(prefixFree(ls)).toBe(true);
    expect(ls.every((l) => l.length <= 2)).toBe(true);
    // Shortest first: no single follows a double.
    const firstDouble = ls.findIndex((l) => l.length === 2);
    expect(ls.slice(firstDouble).every((l) => l.length === 2)).toBe(true);
  }
  // k + 1 targets: give up exactly one single letter, the last one.
  const ls = makeLabels(k + 1);
  expect(ls.filter((l) => l.length === 1).length).toBe(k - 1);
  expect(ls[0]).toBe("a");
  expect(ls[k - 1]).toBe(ALPHABET[k - 1] + "a");
});

test("caps at two letters' worth", () => {
  expect(makeLabels(ALPHABET.length ** 2 + 5).length).toBe(ALPHABET.length ** 2);
});

test("labelTargets: identical targets share a label, order decides who gets the short ones", () => {
  const ts = [
    { kind: "hash", text: "1cf55d5" },
    { kind: "url", text: "https://a.io" },
    { kind: "hash", text: "1cf55d5" },
  ];
  const out = labelTargets(ts);
  expect(out.map((t) => t.label)).toEqual(["a", "s", "a"]);
});

test("labelTargets drops targets beyond the label cap", () => {
  const n = ALPHABET.length ** 2 + 3;
  const ts = Array.from({ length: n }, (_, i) => ({ kind: "hash", text: `abc${i}def` }));
  expect(labelTargets(ts).length).toBe(ALPHABET.length ** 2);
});

// --- keys → action ---

const labels = ["a", "s", "da", "ds"];
const k = (key, mods = {}) => ({ key, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...mods });

test("a complete label picks it", () => {
  expect(hintKey("", k("a"), labels)).toEqual({ state: "done", typed: "a", label: "a", shift: false });
});

test("a prefix waits for the next key", () => {
  expect(hintKey("", k("d"), labels)).toEqual({ state: "pending", typed: "d" });
  expect(hintKey("d", k("s"), labels)).toEqual({ state: "done", typed: "ds", label: "ds", shift: false });
});

test("shift on the last key is reported (copy)", () => {
  expect(hintKey("d", k("S", { shiftKey: true }), labels)).toMatchObject({ state: "done", label: "ds", shift: true });
});

test("a letter that leads nowhere is ignored", () => {
  expect(hintKey("d", k("z"), labels)).toEqual({ state: "pending", typed: "d" });
  expect(hintKey("", k("q"), labels)).toEqual({ state: "pending", typed: "" });
});

test("Backspace removes the last label key; Esc cancels", () => {
  expect(hintKey("d", k("Backspace"), labels)).toEqual({ state: "pending", typed: "" });
  expect(hintKey("", k("Backspace"), labels)).toEqual({ state: "pending", typed: "" });
  expect(hintKey("d", k("Escape"), labels)).toEqual({ state: "cancel", typed: "d" });
});

test("a modified chord cancels; a lone modifier key is ignored", () => {
  expect(hintKey("", k("k", { metaKey: true }), labels).state).toBe("cancel");
  expect(hintKey("", k("c", { ctrlKey: true }), labels).state).toBe("cancel");
  expect(hintKey("d", k("Shift", { shiftKey: true }), labels)).toEqual({ state: "pending", typed: "d" });
  // ⌘ goes down before the J of ⌘⇧J: the modifier alone must not cancel.
  expect(hintKey("d", k("Meta", { metaKey: true }), labels)).toEqual({ state: "pending", typed: "d" });
});

test("actionFor: the mode, with ⇧ meaning copy", () => {
  const url = { kind: "url", text: "https://a.io" };
  const path = { kind: "path", text: "src/x.rs" };
  expect(actionFor(url, "open", false)).toBe("open");
  expect(actionFor(path, "open", false)).toBe("open");
  expect(actionFor(url, "open", true)).toBe("copy");
  expect(actionFor(url, "paste", false)).toBe("paste");
  expect(actionFor(url, "paste", true)).toBe("copy");
  expect(actionFor(url, "copy", false)).toBe("copy");
});

test("actionFor: what can't be opened is copied", () => {
  expect(actionFor({ kind: "hash", text: "1cf55d5" }, "open", false)).toBe("copy");
  expect(actionFor({ kind: "ip", text: "::1" }, "open", false)).toBe("copy");
  // links.js opens http(s) only; any other scheme would be a silent no-op.
  expect(actionFor({ kind: "url", text: "ssh://host/x" }, "open", false)).toBe("copy");
});
