// Pins the keys the terminal reads before xterm (ui/src/termKeys.js): which
// Option key is Meta under Settings ▸ Terminal ▸ Option as Meta, and the
// Shift+Enter that an agent takes as a newline.
import { test, expect } from "bun:test";
import { trackOption, optionIsMeta, isShiftEnter, ALT_ENTER, OPTION_META_MODES } from "../src/termKeys.js";

const key = (type, code, extra = {}) => ({ type, code, altKey: false, ...extra });

test("both stays the default: either Option is Meta, held or not", () => {
  expect(OPTION_META_MODES).toEqual(["both", "left", "off"]);
  expect(optionIsMeta("both")).toBe(true);
  expect(optionIsMeta(undefined)).toBe(true); // a settings file from before the setting
  expect(optionIsMeta("both", { right: true })).toBe(true);
});

test("off: Option types characters, so # @ [ reach the shell on UK and German layouts", () => {
  expect(optionIsMeta("off")).toBe(false);
  expect(optionIsMeta("off", { left: true })).toBe(false);
});

test("left only: the left Option is Meta, the right one types", () => {
  const held = { left: false, right: false };
  trackOption(held, key("keydown", "AltLeft", { altKey: true }));
  expect(optionIsMeta("left", held)).toBe(true);
  trackOption(held, key("keydown", "KeyB", { altKey: true })); // the chord itself changes nothing
  expect(optionIsMeta("left", held)).toBe(true);
  trackOption(held, key("keyup", "AltLeft"));
  expect(optionIsMeta("left", held)).toBe(false);
  trackOption(held, key("keydown", "AltRight", { altKey: true }));
  expect(optionIsMeta("left", held)).toBe(false);
  trackOption(held, key("keydown", "AltLeft", { altKey: true })); // both held: the right one asked to type
  expect(optionIsMeta("left", held)).toBe(false);
});

test("a key with no Option down clears a keyup lost to a focus change", () => {
  const held = { left: true, right: true };
  trackOption(held, key("keydown", "KeyA"));
  expect(held).toEqual({ left: false, right: false });
});

test("Shift+Enter alone is the newline chord; ⌥↩'s ESC CR is what it sends", () => {
  expect(ALT_ENTER).toBe("\x1b\r");
  const ev = (extra) => ({ type: "keydown", key: "Enter", shiftKey: true, altKey: false, ctrlKey: false, metaKey: false, ...extra });
  expect(isShiftEnter(ev())).toBe(true);
  expect(isShiftEnter(ev({ shiftKey: false }))).toBe(false);
  expect(isShiftEnter(ev({ metaKey: true }))).toBe(false);
  expect(isShiftEnter(ev({ altKey: true }))).toBe(false);
  expect(isShiftEnter(ev({ key: "a" }))).toBe(false);
  expect(isShiftEnter(null)).toBe(false);
});
