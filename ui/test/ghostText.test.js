// AI inline completion, the pure half (ui/src/ghostText.js): the
// fill-in-the-middle prompt handed to the user's own `claude` CLI, the
// scrubbing of what comes back, the per-spot cache, the request state
// machine that decides which answer may be shown, and the predicate that
// says when automatic mode is allowed to ask at all.
//
// Nothing here touches CodeMirror or Tauri; ghostTextUi.js is the thin
// surface over it.
import { test, expect } from "bun:test";
import {
  buildPrompt, tailWindow, headWindow, cleanCompletion, cacheKey, createCache,
  idle, begin, settle, fail, dismiss, edit, moved, accept, autoEligible,
} from "../src/ghostText.js";

// ---- Windows ------------------------------------------------------------

test("tailWindow keeps the last N chars, starting on a line boundary", () => {
  const text = "line one\nline two\nline three\nline four";
  const w = tailWindow(text, 22);
  // 22 chars back from the end lands mid "line two"; the window opens at the
  // next line start instead.
  expect(w).toBe("line three\nline four");
  expect(text.endsWith(w)).toBe(true);
});

test("tailWindow always keeps the caret's own line, even when it alone is too long", () => {
  const text = "short\n" + "x".repeat(100);
  expect(tailWindow(text, 20)).toBe("x".repeat(100));
});

test("tailWindow with the caret on a fresh empty line still carries the lines above", () => {
  // The last line is "", which fits trivially — the budget must go to the
  // lines above rather than yield an empty window.
  const text = "alpha\nbeta\ngamma\n";
  expect(tailWindow(text, 11)).toBe("beta\ngamma\n");
});

test("headWindow keeps the first N chars, ending on a line boundary", () => {
  const text = "rest of line\nnext\nafter that\nfar away";
  const w = headWindow(text, 20);
  expect(w).toBe("rest of line\nnext");
  expect(text.startsWith(w)).toBe(true);
});

test("a text within budget comes back whole", () => {
  expect(tailWindow("a\nb", 100)).toBe("a\nb");
  expect(headWindow("a\nb", 100)).toBe("a\nb");
});

// ---- The prompt ---------------------------------------------------------

test("buildPrompt names the file and language and marks the caret", () => {
  const p = buildPrompt({
    path: "src/foo.js", language: "javascript",
    before: "const a = 1;\nconst b = ", after: ";\nconsole.log(a + b);",
  });
  expect(p).toContain("src/foo.js");
  expect(p).toContain("javascript");
  expect(p).toContain("const b = <CURSOR>;\nconsole.log(a + b);");
  // The instruction is the compact one: code only, no fences, stop at a
  // boundary, a handful of lines.
  expect(p).toMatch(/ONLY the code/);
  expect(p).toMatch(/no markdown fences/i);
  expect(p).toMatch(/8 lines/);
  // The marker is defined once, on the line above the code, and appears in
  // the code exactly once — or the model can't know where to write. The
  // instruction speaks of "the cursor" so it doesn't add a third.
  const [head, ...rest] = p.split("marked <CURSOR>:\n");
  expect(rest.length).toBe(1);
  expect(head).not.toContain("<CURSOR>");
  expect(rest[0].split("<CURSOR>").length).toBe(2);
});

test("buildPrompt never leaks text beyond the two windows", () => {
  const before = Array.from({ length: 50 }, (_, i) => `before line ${i} SECRET_B${i}`).join("\n");
  const after = Array.from({ length: 50 }, (_, i) => `after line ${i} SECRET_A${i}`).join("\n");
  const p = buildPrompt({ path: "f.py", language: "python", before, after, maxBefore: 80, maxAfter: 60 });
  expect(p).toContain("SECRET_B49"); // the caret's line
  expect(p).not.toContain("SECRET_B0 "); // the top of the file
  expect(p).toContain("SECRET_A0"); // the rest of the caret's line
  expect(p).not.toContain("SECRET_A49");
  // Windows open and close on line boundaries: no half lines in the prompt.
  const code = p.slice(p.indexOf("before line"));
  expect(code.startsWith("before line ")).toBe(true);
});

test("buildPrompt copes with a nameless buffer and no language", () => {
  const p = buildPrompt({ path: null, language: null, before: "x", after: "" });
  expect(p).toContain("x<CURSOR>");
  expect(p).not.toContain("null");
  expect(p).not.toContain("undefined");
});

// ---- Cleaning the answer ------------------------------------------------

const ctx = { before: "function add(a, b) {\n  return ", after: "\n}\n" };

test("a fenced block is unwrapped", () => {
  expect(cleanCompletion("```js\na + b;\n```", ctx)).toBe("a + b;");
  expect(cleanCompletion("```\na + b;\n```\n", ctx)).toBe("a + b;");
});

test("a 'Here is…' preamble is dropped", () => {
  expect(cleanCompletion("Here is the completion:\na + b;", ctx)).toBe("a + b;");
  expect(cleanCompletion("Sure! The code to insert is:\n\na + b;", ctx)).toBe("a + b;");
});

test("a repeat of the caret line's prefix is stripped", () => {
  expect(cleanCompletion("  return a + b;", ctx)).toBe("a + b;");
  // And a repeat of the last few lines, when the model echoes the window.
  expect(cleanCompletion("function add(a, b) {\n  return a + b;", ctx)).toBe("a + b;");
});

test("text that duplicates what follows the caret is stripped from the end", () => {
  expect(cleanCompletion("a + b;\n}\n", ctx)).toBe("a + b;");
  expect(cleanCompletion("a + b;\n}", ctx)).toBe("a + b;");
  // A repeat of the rest of the caret line, when there is one.
  expect(cleanCompletion("foo(x)", { before: "const y = ", after: ")\nnext" })).toBe("foo(x");
});

test("a <CURSOR> echo, stray backticks and trailing whitespace go", () => {
  expect(cleanCompletion("<CURSOR>a + b;   \n\n", ctx)).toBe("a + b;");
  expect(cleanCompletion("`a + b;`", ctx)).toBe("a + b;");
});

test("nothing usable comes back as the empty string", () => {
  expect(cleanCompletion("   \n\t\n", ctx)).toBe("");
  expect(cleanCompletion("", ctx)).toBe("");
  expect(cleanCompletion(null, ctx)).toBe("");
  // Only a repeat of what is already there.
  expect(cleanCompletion("  return \n}", ctx)).toBe("");
  expect(cleanCompletion("```\n```", ctx)).toBe("");
});

test("a leading newline is kept: the model may be opening the next line", () => {
  expect(cleanCompletion("\n  next();", { before: "first();", after: "" })).toBe("\n  next();");
});

// ---- Cache --------------------------------------------------------------

test("cacheKey is stable for the same spot and differs across spots", () => {
  expect(cacheKey("ab", "cd")).toBe(cacheKey("ab", "cd"));
  expect(cacheKey("ab", "cd")).not.toBe(cacheKey("abc", "d"));
  expect(cacheKey("ab", "cd")).not.toBe(cacheKey("ab", "ce"));
});

test("cacheKey only sees the windows, so a far-away edit doesn't miss", () => {
  const far = "x".repeat(20000) + "\n";
  expect(cacheKey(far + "near", "after")).toBe(cacheKey("y" + far + "near", "after"));
});

test("the cache is an LRU of 20", () => {
  const c = createCache();
  for (let i = 0; i < 20; i++) c.set(`k${i}`, `v${i}`);
  expect(c.get("k0")).toBe("v0"); // touched: now the newest
  c.set("k20", "v20"); // evicts k1, the oldest untouched
  expect(c.get("k1")).toBeUndefined();
  expect(c.get("k0")).toBe("v0");
  expect(c.get("k20")).toBe("v20");
  expect(c.size).toBe(20);
});

test("createCache honours a custom size", () => {
  const c = createCache(2);
  c.set("a", 1); c.set("b", 2); c.set("c", 3);
  expect(c.get("a")).toBeUndefined();
  expect(c.get("b")).toBe(2);
});

// ---- State machine ------------------------------------------------------

test("a request goes pending and its answer shows", () => {
  let s = idle();
  expect(s.kind).toBe("idle");
  s = begin(s, 1);
  expect(s).toEqual({ kind: "pending", id: 1 });
  s = settle(s, 1, "a + b;");
  expect(s).toEqual({ kind: "shown", text: "a + b;" });
});

test("only the latest request may show: stale answers are ignored", () => {
  let s = begin(idle(), 1);
  s = begin(s, 2); // a newer request superseded the first
  expect(settle(s, 1, "old")).toBe(s); // unchanged, still pending 2
  expect(settle(s, 2, "new")).toEqual({ kind: "shown", text: "new" });
  // An answer for a request that already showed can't replace it either.
  const shown = settle(s, 2, "new");
  expect(settle(shown, 2, "again")).toBe(shown);
});

test("an empty answer, or a failure, returns to idle", () => {
  const s = begin(idle(), 3);
  expect(settle(s, 3, "")).toEqual({ kind: "idle" });
  expect(fail(s, 3)).toEqual({ kind: "idle" });
  expect(fail(s, 2)).toBe(s); // a stale failure changes nothing
});

test("dismissing drops a pending request so its answer never shows", () => {
  let s = begin(idle(), 4);
  s = dismiss(s);
  expect(s.kind).toBe("dismissed");
  expect(settle(s, 4, "late")).toBe(s);
  expect(dismiss({ kind: "shown", text: "x" }).kind).toBe("dismissed");
});

test("an edit dismisses a shown suggestion, unless it types the suggestion's prefix", () => {
  const shown = settle(begin(idle(), 5), 5, "a + b;");
  expect(edit(shown, "a +")).toEqual({ kind: "shown", text: " b;" });
  expect(edit(shown, "a + b;")).toEqual({ kind: "idle" }); // fully typed
  expect(edit(shown, "z")).toEqual({ kind: "idle" });
  expect(edit(shown, "")).toEqual({ kind: "idle" }); // a deletion
  expect(edit(shown, null)).toEqual({ kind: "idle" }); // not a plain insertion
});

test("an edit while pending drops the request; a caret move drops everything", () => {
  expect(edit(begin(idle(), 6), "a").kind).toBe("idle");
  expect(moved(begin(idle(), 6)).kind).toBe("idle");
  expect(moved({ kind: "shown", text: "x" }).kind).toBe("idle");
  // A fresh spot is a fresh start: an earlier Esc doesn't follow the caret.
  expect(moved({ kind: "dismissed" }).kind).toBe("idle");
  expect(edit({ kind: "dismissed" }, "a").kind).toBe("idle");
});

test("accepting hands over the text and goes idle", () => {
  expect(accept({ kind: "shown", text: "a + b;" })).toEqual({ text: "a + b;", next: { kind: "idle" } });
  expect(accept(idle())).toBeNull();
  expect(accept(begin(idle(), 7))).toBeNull();
});

// ---- Automatic mode -----------------------------------------------------

test("auto asks only in auto mode, at the end of a non-empty line, with no popup", () => {
  const ok = { mode: "auto", state: idle(), lineBefore: "  const x = foo(", lineAfter: "", popupOpen: false };
  expect(autoEligible(ok)).toBe(true);
  expect(autoEligible({ ...ok, mode: "manual" })).toBe(false);
  expect(autoEligible({ ...ok, mode: "off" })).toBe(false);
  expect(autoEligible({ ...ok, lineBefore: "   " })).toBe(false); // empty line
  expect(autoEligible({ ...ok, lineAfter: "bar" })).toBe(false); // mid-line
  expect(autoEligible({ ...ok, lineBefore: "  const x = fo", lineAfter: "o(" })).toBe(false); // mid-word
  expect(autoEligible({ ...ok, lineAfter: "   " })).toBe(true); // trailing spaces still count as EOL
  expect(autoEligible({ ...ok, popupOpen: true })).toBe(false);
});

test("auto does not re-ask at a spot that was dismissed, is pending, or already shows", () => {
  const ok = { mode: "auto", state: idle(), lineBefore: "x =", lineAfter: "", popupOpen: false };
  expect(autoEligible({ ...ok, state: { kind: "dismissed" } })).toBe(false);
  expect(autoEligible({ ...ok, state: begin(idle(), 1) })).toBe(false);
  expect(autoEligible({ ...ok, state: { kind: "shown", text: "y" } })).toBe(false);
});
