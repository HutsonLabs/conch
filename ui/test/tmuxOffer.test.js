// Pins the launch offer's decision (ui/src/tmuxOffer.js shouldOfferTmux).
// It once asked a launch without tmux to install it; shell holders, the
// default since #50, need no tmux, so it asks nobody — every case that once
// offered is quiet now, and so is every case that always was.
import { test, expect } from "bun:test";

import { shouldOfferTmux } from "../src/tmuxOffer.js";

const absent = { available: false, install_hint: "brew install tmux" };
const tooOld = { available: false, too_old: true, version: "3.0a", install_hint: "brew install tmux" };
const present = { available: true, version: "3.7c" };

test("never offers, even with tmux absent or too old and nobody having said no", () => {
  expect(shouldOfferTmux({ info: absent, offer: true, browser: false })).toBe(false);
  expect(shouldOfferTmux({ info: absent, offer: undefined, browser: false })).toBe(false);
  expect(shouldOfferTmux({ info: tooOld, offer: true, browser: false })).toBe(false);
});

test("stays quiet where it always did", () => {
  expect(shouldOfferTmux({ info: present, offer: true, browser: false })).toBe(false);
  expect(shouldOfferTmux({ info: absent, offer: false, browser: false })).toBe(false);
  expect(shouldOfferTmux({ info: absent, offer: true, browser: true })).toBe(false);
  expect(shouldOfferTmux({ info: null, offer: true, browser: false })).toBe(false);
});
