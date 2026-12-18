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

// Q18: the phone's terminal starts at 13pt, or 19pt when the app starts at an
// accessibility text size (mobileA11y.js termStartSize, settings.js measures
// the size); the desktop's 13pt is untouched. The phone's own default is
// pinned end to end in ui/e2e/mobileA11y.test.js (it needs html.mobile).
test("the desktop terminal still starts at 13pt; the phone's start size comes from Dynamic Type (Q18)", async () => {
  const { termStartSize } = await import("../src/mobileA11y.js");
  expect(DEFAULTS.termFontSize).toBe(13);
  expect(termStartSize({ ax: false })).toBe(13);
  expect(termStartSize({ ax: true })).toBe(19);
});

// An agent with no pane the phone can attach to (a background Claude session,
// a `th agent run` agent) opens as a new shell in its project on its server,
// running the agent CLI's own agents view: this command, the user's own,
// verbatim (slice D1).
test("the phone opens a paneless agent with the user's own agents command", () => {
  expect(DEFAULTS["mobile.agentsCommand"]).toBe("claude agents --dangerously-skip-permissions");
});
