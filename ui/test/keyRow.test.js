// Pins ui/src/keyRow.js: the bytes the phone's key row sends, and its sticky
// Ctrl (docs/mobile.md "Typing").
import { test, expect } from "bun:test";
import { KEYS, keyBytes, ctrlByte, createKeyRow } from "../src/keyRow.js";

test("the row is Esc, Ctrl, Tab, the arrows, | and ~", () => {
  expect(KEYS.map((k) => k.id)).toEqual(["esc", "ctrl", "tab", "up", "down", "left", "right", "pipe", "tilde"]);
});

test("arrows are CSI normally, SS3 under application cursor keys, xterm's ;5 with Ctrl", () => {
  expect(keyBytes("up")).toBe("\x1b[A");
  expect(keyBytes("left", { appCursor: true })).toBe("\x1bOD");
  expect(keyBytes("right", { ctrl: true })).toBe("\x1b[1;5C");
  expect(keyBytes("esc")).toBe("\x1b");
  expect(keyBytes("tab")).toBe("\t");
  expect(keyBytes("pipe")).toBe("|");
  expect(keyBytes("tilde")).toBe("~");
  expect(keyBytes("nope")).toBe("");
});

test("Ctrl+letter is its C0 code, either case; the punctuation chords are a terminal's", () => {
  expect(ctrlByte("c")).toBe("\x03");
  expect(ctrlByte("C")).toBe("\x03");
  expect(ctrlByte("a")).toBe("\x01");
  expect(ctrlByte("z")).toBe("\x1a");
  expect(ctrlByte("[")).toBe("\x1b");
  expect(ctrlByte(" ")).toBe("\x00");
  expect(ctrlByte("?")).toBe("\x7f");
  expect(ctrlByte("é")).toBeNull();
  expect(ctrlByte("ab")).toBeNull();
});

test("Ctrl is sticky: one tap modifies the next key only, two lock it, three release", () => {
  const row = createKeyRow();
  expect(row.press("ctrl")).toBe("");
  expect(row.ctrl).toBe("once");
  expect(row.consume("c")).toBe("\x03");
  expect(row.ctrl).toBe("off");
  expect(row.consume("c")).toBeNull(); // spent: goes through as typed

  row.press("ctrl");
  row.press("ctrl");
  expect(row.ctrl).toBe("lock");
  expect(row.consume("a")).toBe("\x01");
  expect(row.consume("e")).toBe("\x05");
  expect(row.press("up")).toBe("\x1b[1;5A");
  expect(row.ctrl).toBe("lock");
  row.press("ctrl");
  expect(row.ctrl).toBe("off");
});

test("an armed Ctrl lets a word (autocorrect, a paste) through untouched and stays armed", () => {
  const row = createKeyRow();
  row.press("ctrl");
  expect(row.consume("hello")).toBeNull();
  expect(row.ctrl).toBe("once");
  expect(row.press("left")).toBe("\x1b[1;5D");
  expect(row.ctrl).toBe("off");
});
