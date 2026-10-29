import { test, expect } from "bun:test";
import {
  parseProgress, tabProgress, parseOsc9Message, parseOsc777, kittyAssembler, messageText,
  markAttention, clearAttention, tabNote,
} from "../src/oscSignals.js";

// ---- OSC 9;4 progress (ConEmu) -------------------------------------------------

test("4;0 clears", () => {
  expect(parseProgress("4;0")).toEqual({ state: "clear" });
  expect(parseProgress("4;0;50")).toEqual({ state: "clear" });
});

test("4;1;pct is a determinate percent", () => {
  expect(parseProgress("4;1;0")).toEqual({ state: "value", pct: 0 });
  expect(parseProgress("4;1;42")).toEqual({ state: "value", pct: 42 });
  expect(parseProgress("4;1;100")).toEqual({ state: "value", pct: 100 });
});

test("a percent past 100 is clamped, a missing one reads as 0", () => {
  expect(parseProgress("4;1;250")).toEqual({ state: "value", pct: 100 });
  expect(parseProgress("4;1")).toEqual({ state: "value", pct: 0 });
  expect(parseProgress("4;1;")).toEqual({ state: "value", pct: 0 });
});

test("4;2 is an error, with or without a percent", () => {
  expect(parseProgress("4;2")).toEqual({ state: "error", pct: null });
  expect(parseProgress("4;2;70")).toEqual({ state: "error", pct: 70 });
});

test("4;3 is indeterminate", () => {
  expect(parseProgress("4;3")).toEqual({ state: "indeterminate" });
  expect(parseProgress("4;3;10")).toEqual({ state: "indeterminate" });
});

test("4;4 (paused) is treated as clear", () => {
  expect(parseProgress("4;4")).toEqual({ state: "clear" });
  expect(parseProgress("4;4;30")).toEqual({ state: "clear" });
});

test("a payload that is not a progress report is not one", () => {
  // iTerm2's OSC 9 message, and ConEmu's other OSC 9 sub-commands.
  expect(parseProgress("build finished")).toBeNull();
  expect(parseProgress("40 tests passed")).toBeNull();
  expect(parseProgress("9;C:\\Users")).toBeNull();
  expect(parseProgress("")).toBeNull();
  expect(parseProgress(undefined)).toBeNull();
});

test("a malformed progress report is ignored, not guessed at", () => {
  for (const bad of ["4;5", "4;9;10", "4;x", "4;1;abc", "4;1;-5", "4;1;4.5", "4;01x", "4;1;50;9", "4;2;x"]) {
    expect([bad, parseProgress(bad)]).toEqual([bad, { state: "invalid" }]);
  }
  // Leading space: not ConEmu's syntax at all, so it is someone's text.
  expect(parseProgress(" 4;1;5")).toBeNull();
});

test("a bare 4 or a 4; prefix counts as progress, so it never reads as a message", () => {
  expect(parseProgress("4")).toEqual({ state: "invalid" });
  expect(parseProgress("4;")).toEqual({ state: "invalid" });
});

// ---- the tab follows its shells --------------------------------------------------

test("a tab shows no progress until a shell reports one", () => {
  expect(tabProgress([])).toBeNull();
  expect(tabProgress([null, undefined])).toBeNull();
});

test("a tab shows its shell's progress", () => {
  expect(tabProgress([{ state: "value", pct: 30 }])).toEqual({ state: "value", pct: 30 });
  expect(tabProgress([{ state: "indeterminate" }])).toEqual({ state: "indeterminate" });
  expect(tabProgress([{ state: "error", pct: null }])).toEqual({ state: "error", pct: null });
});

test("across splits an error outranks a spinner, which outranks a percent", () => {
  const v = { state: "value", pct: 60 };
  const busy = { state: "indeterminate" };
  const err = { state: "error", pct: 10 };
  expect(tabProgress([v, busy])).toEqual(busy);
  expect(tabProgress([v, busy, err])).toEqual(err);
  // Two percents: the one furthest behind is what the tab is waiting on.
  expect(tabProgress([v, { state: "value", pct: 20 }])).toEqual({ state: "value", pct: 20 });
});

// ---- messages: OSC 9 (iTerm2), OSC 777 (urxvt), OSC 99 (kitty) -------------------

test("OSC 9 text is a message", () => {
  expect(parseOsc9Message("build finished")).toEqual({ title: "", body: "build finished" });
  expect(parseOsc9Message("3 tests failed; see log")).toEqual({ title: "", body: "3 tests failed; see log" });
});

test("OSC 9;4 progress and ConEmu's other sub-commands are not messages", () => {
  for (const d of ["4;1;50", "4;3", "4;0", "4", "4;", "4;9", "9;C:\\Users", "1;500", "2;hello", "12", ""]) {
    expect([d, parseOsc9Message(d)]).toEqual([d, null]);
  }
  expect(parseOsc9Message(undefined)).toBeNull();
});

test("OSC 777;notify carries a title and a body, the body keeping its semicolons", () => {
  expect(parseOsc777("notify;Build;done in 3s")).toEqual({ title: "Build", body: "done in 3s" });
  expect(parseOsc777("notify;Tests;2 failed; 40 passed")).toEqual({ title: "Tests", body: "2 failed; 40 passed" });
  expect(parseOsc777("notify;Only a title")).toEqual({ title: "Only a title", body: "" });
});

test("OSC 777 that isn't notify, or says nothing, is ignored", () => {
  expect(parseOsc777("preexec")).toBeNull();
  expect(parseOsc777("precmd;x")).toBeNull();
  expect(parseOsc777("notify")).toBeNull();
  expect(parseOsc777("notify;;")).toBeNull();
  expect(parseOsc777(undefined)).toBeNull();
});

test("kitty OSC 99: a bare payload is the title, complete in one", () => {
  const k = kittyAssembler();
  expect(k.feed(";Hello world")).toEqual({ title: "Hello world", body: "" });
});

test("kitty OSC 99: title and body as separate chunks under one id, d=0 until the last", () => {
  const k = kittyAssembler();
  expect(k.feed("i=1:d=0;Build")).toBeNull();
  expect(k.feed("i=1:d=0;er")).toBeNull();
  expect(k.feed("i=1:p=body;finished: 0 errors")).toEqual({ title: "Builder", body: "finished: 0 errors" });
  // The id is free again afterwards.
  expect(k.feed("i=1;Again")).toEqual({ title: "Again", body: "" });
});

test("kitty OSC 99: chunks under different ids don't mix", () => {
  const k = kittyAssembler();
  expect(k.feed("i=a:d=0;Alpha")).toBeNull();
  expect(k.feed("i=b:d=0;Beta")).toBeNull();
  expect(k.feed("i=a:d=1:p=body;one")).toEqual({ title: "Alpha", body: "one" });
  expect(k.feed("i=b:p=body;two")).toEqual({ title: "Beta", body: "two" });
});

test("kitty OSC 99: e=1 payloads are base64 UTF-8", () => {
  const k = kittyAssembler();
  const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
  expect(k.feed(`i=x:d=0:e=1;${b64("Ünïcode ✓")}`)).toBeNull();
  expect(k.feed(`i=x:e=1:p=body;${b64("a;b:c")}`)).toEqual({ title: "Ünïcode ✓", body: "a;b:c" });
  expect(k.feed("e=1;!!!not base64")).toBeNull();
});

test("kitty OSC 99: a payload may itself hold semicolons", () => {
  expect(kittyAssembler().feed("p=title;a;b")).toEqual({ title: "a;b", body: "" });
});

test("kitty OSC 99: queries, closes, icons and empty notifications are not messages", () => {
  const k = kittyAssembler();
  expect(k.feed("i=1:p=?;")).toBeNull();
  expect(k.feed("i=1:p=close;")).toBeNull();
  expect(k.feed("i=1:p=alive;")).toBeNull();
  expect(k.feed("i=1:p=icon;abc")).toBeNull();
  expect(k.feed("i=1;")).toBeNull();
  expect(k.feed("")).toBeNull();
  expect(k.feed("no semicolon")).toBeNull();
  // Unknown keys and other actions are ignored, not fatal.
  expect(k.feed("i=1:u=2:a=-focus:o=always:zz=9;Ping")).toEqual({ title: "Ping", body: "" });
});

test("kitty OSC 99: abandoned d=0 chunks are bounded, not held forever", () => {
  const k = kittyAssembler();
  for (let i = 0; i < 100; i++) k.feed(`i=n${i}:d=0;${"x".repeat(100)}`);
  expect(k.pending()).toBeLessThanOrEqual(16);
  k.feed(`i=big:d=0;${"y".repeat(10_000)}`);
  const done = k.feed("i=big:p=body;z");
  expect(done.title.length).toBeLessThanOrEqual(4096);
});

test("a message reads as one tidy line for the tooltip", () => {
  expect(messageText({ title: "Build", body: "done" })).toBe("Build: done");
  expect(messageText({ title: "", body: "done" })).toBe("done");
  expect(messageText({ title: "Build", body: "" })).toBe("Build");
  expect(messageText({ title: " a\x1b[31m\n\tb ", body: "c\u0007" })).toBe("a [31m b: c");
  expect(messageText({ title: "x".repeat(1000), body: "" }).length).toBeLessThanOrEqual(300);
  expect(messageText(null)).toBe("");
});

// ---- attention on the tab ---------------------------------------------------------

test("a message marks an unfocused shell; focusing it clears the mark", () => {
  const pane = {};
  expect(markAttention(pane, { focused: false, note: "Build: done", at: 1 })).toBe(true);
  expect(pane.rang).toBe(true);
  expect(pane.note).toBe("Build: done");
  expect(clearAttention(pane)).toBe(true);
  expect(pane.rang).toBe(false);
  // The last message stays as the tooltip after the mark is gone.
  expect(pane.note).toBe("Build: done");
  expect(clearAttention(pane)).toBe(false);
});

test("a message to the shell you're typing in leaves no mark but still updates the note", () => {
  const pane = {};
  expect(markAttention(pane, { focused: true, note: "hi", at: 1 })).toBe(true);
  expect(pane.rang).toBeFalsy();
  expect(pane.note).toBe("hi");
  expect(markAttention(pane, { focused: true, note: "hi", at: 2 })).toBe(false);
});

test("a second mark on a marked shell changes nothing unless the note does", () => {
  const pane = {};
  markAttention(pane, { focused: false, note: null, at: 1 });
  expect(markAttention(pane, { focused: false, note: null, at: 2 })).toBe(false);
  expect(markAttention(pane, { focused: false, note: "new", at: 3 })).toBe(true);
});

test("the tab's tooltip note is the newest message among its shells", () => {
  expect(tabNote([{}, { note: null }])).toBeNull();
  expect(tabNote([{ note: "old", noteAt: 1 }, { note: "new", noteAt: 5 }, {}])).toBe("new");
});
