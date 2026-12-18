// The iPhone redesign's settings, added up front (design/plans/iphone-redesign.md
// §3, "The D-pad" and "State and settings keys"): the D-pad is off until the
// person turns it on, for the right hand, medium, fading when idle, repeating
// when held. They sit beside the key rows', which stay as they were.
import { test, expect } from "bun:test";
import { DEFAULTS } from "../src/settings.js";

test("the D-pad's settings ship off, right-handed, medium, fading and repeating", () => {
  expect(DEFAULTS["mobile.dpad"]).toBe(false);
  expect(DEFAULTS["mobile.dpad.hand"]).toBe("right");
  expect(DEFAULTS["mobile.dpad.size"]).toBe("medium");
  expect(DEFAULTS["mobile.dpad.fade"]).toBe(true);
  expect(DEFAULTS["mobile.dpad.repeat"]).toBe(true);
});

test("the key rows' settings are unchanged: null is the shipped row", () => {
  expect(DEFAULTS["mobile.keyRow.terminal"]).toBeNull();
  expect(DEFAULTS["mobile.keyRow.editor"]).toBeNull();
});

test("no redesign flag: the new UI replaces the old in place (Q32)", () => {
  expect("mobile.redesign" in DEFAULTS).toBe(false);
});
