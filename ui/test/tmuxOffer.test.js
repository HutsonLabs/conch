// Pins the launch offer's decision (ui/src/tmuxOffer.js shouldOfferTmux):
// when term.hut starts without tmux it may ask once — and the cases that
// must stay quiet are the ones worth pinning, because each is a nag that
// would land on every single launch.
import { test, expect } from "bun:test";

import { shouldOfferTmux } from "../src/tmuxOffer.js";

const absent = { available: false, install_hint: "brew install tmux" };
const tooOld = { available: false, too_old: true, version: "3.0a", install_hint: "brew install tmux" };
const present = { available: true, version: "3.7c" };

test("offers when tmux is absent and nobody has said no", () => {
  expect(shouldOfferTmux({ info: absent, offer: true, browser: false })).toBe(true);
  // The preference's default is undefined until first written; that is "ask".
  expect(shouldOfferTmux({ info: absent, offer: undefined, browser: false })).toBe(true);
});

test("an installed-but-too-old tmux is offered an update the same way", () => {
  expect(shouldOfferTmux({ info: tooOld, offer: true, browser: false })).toBe(true);
});

test("stays quiet once tmux is there", () => {
  expect(shouldOfferTmux({ info: present, offer: true, browser: false })).toBe(false);
});

test("stays quiet after don't-ask-again", () => {
  expect(shouldOfferTmux({ info: absent, offer: false, browser: false })).toBe(false);
});

/// A served browser page never gets tmux shells (web/dispatch.rs), so
/// asking it to install tmux would change nothing it can see.
test("stays quiet on a served browser page", () => {
  expect(shouldOfferTmux({ info: absent, offer: true, browser: true })).toBe(false);
});

test("stays quiet when the probe never answered", () => {
  expect(shouldOfferTmux({ info: null, offer: true, browser: false })).toBe(false);
  expect(shouldOfferTmux({ info: undefined, offer: true, browser: false })).toBe(false);
});
