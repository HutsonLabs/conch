// The phone's keyboard as mobileTyping.js reads it, and when the layout goes
// short (mobileViewport.js).
import { test, expect } from "bun:test";
import { keyboardHeight, keyboardUp, shortScreen, SHORT_PX } from "../src/mobileViewport.js";

test("the keyboard is what the visual viewport lost at the bottom", () => {
  expect(keyboardHeight(844, { height: 508, offsetTop: 0 })).toBe(336);
  // iOS scrolled the visual viewport: the offset isn't keyboard.
  expect(keyboardHeight(844, { height: 508, offsetTop: 20 })).toBe(316);
  expect(keyboardHeight(844, { height: 844, offsetTop: 0 })).toBe(0);
  expect(keyboardHeight(844, { height: 900, offsetTop: 0 })).toBe(0); // never negative
  expect(keyboardHeight(844, null)).toBe(0); // no visual viewport API
});

test("an accessory strip or a hardware keyboard's bar is not a keyboard", () => {
  expect(keyboardUp(44)).toBe(false);
  expect(keyboardUp(60)).toBe(false);
  expect(keyboardUp(61)).toBe(true);
});

test("short: an iPhone on its side with the keyboard up, never one upright", () => {
  // iPhone 16 Pro upright, keyboard up: 844 − 336.
  expect(shortScreen(336, 508)).toBe(false);
  // iPhone SE upright, keyboard up: 667 − 260.
  expect(shortScreen(260, 407)).toBe(false);
  // On its side (390 tall), keyboard up: about 200 left.
  expect(shortScreen(190, 200)).toBe(true);
  // Pro Max on its side: 430 − 200.
  expect(shortScreen(200, 230)).toBe(true);
  // On its side with no keyboard (a hardware one): the full layout.
  expect(shortScreen(0, 390)).toBe(false);
  expect(shortScreen(0, SHORT_PX - 1)).toBe(false);
});
