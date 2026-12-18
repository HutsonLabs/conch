// The phone's keyboard as mobileTyping.js reads it, and when the layout goes
// short (mobileViewport.js).
import { test, expect } from "bun:test";
import { keyboardHeight, keyboardUp, shortScreen, typingLayout, SHORT_PX } from "../src/mobileViewport.js";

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

test("typing's layout: the capsule upright, nothing on its side, and no compose line in the short layout (Q6)", () => {
  // Upright with the keyboard up: the top folds to the capsule, the compose line may show.
  expect(typingLayout(336, 508, { typing: true })).toEqual({ up: true, short: false, top: "capsule", compose: true });
  // On its side with the keyboard up: no chrome at all, and the key row only.
  expect(typingLayout(190, 200, { typing: true })).toEqual({ up: true, short: true, top: "none", compose: false });
  // Not typing: the full top whatever the keyboard does (a search field has it).
  expect(typingLayout(336, 508)).toEqual({ up: true, short: false, top: "full", compose: true });
  // Typing on a hardware keyboard: still folded, the compose line as usual.
  expect(typingLayout(0, 844, { typing: true })).toEqual({ up: false, short: false, top: "capsule", compose: true });
});
