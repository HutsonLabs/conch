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

// Settings › Keyboard (design/iphone/session.html M; DP4): the page's model,
// and the explicit size. Medium picked at an accessibility size stays Medium;
// left alone, the pad starts at Large there (session M note 3).
test("a picked size is recorded as picked, and the default is Large only at the AX sizes", async () => {
  const { dpadSize, keyboardChange } = await import("../src/mobileSettingsKeyboard.js");
  expect(DEFAULTS["mobile.dpad.sizeChosen"]).toBe(false);
  expect(dpadSize({ size: "medium", chosen: false, ax: false })).toBe("medium");
  expect(dpadSize({ size: "medium", chosen: false, ax: true })).toBe("large");
  expect(dpadSize({ size: "medium", chosen: true, ax: true })).toBe("medium");
  // An older stored size other than Medium was picked.
  expect(dpadSize({ size: "small", chosen: false, ax: true })).toBe("small");
  expect(keyboardChange("size", "medium").patch).toEqual({ "mobile.dpad.size": "medium", "mobile.dpad.sizeChosen": true });
  expect(keyboardChange("hand", "left")).toEqual({ patch: { "mobile.dpad.hand": "left" }, resetSpot: true });
  expect(keyboardChange("dpad", true).patch).toEqual({ "mobile.dpad": true });
  expect(keyboardChange("fade", false).patch).toEqual({ "mobile.dpad.fade": false });
  expect(keyboardChange("repeat", false).patch).toEqual({ "mobile.dpad.repeat": false });
});

test("Settings › Keyboard: the key row, then the D-pad's switch, hand, size, fade and repeat in words", async () => {
  const { keyboardPage } = await import("../src/mobileSettingsKeyboard.js");
  const m = keyboardPage({ keys: 15, on: true });
  expect(m.title).toBe("Keyboard");
  expect(m.sections.map((s) => s.title)).toEqual(["Key row", "D-pad"]);
  const [keys, dpad] = m.sections;
  expect(keys.rows).toEqual([expect.objectContaining({ title: "Customize keys", value: "15 keys" })]);
  expect(dpad.rows.map((r) => [r.title, r.meta ?? null])).toEqual([
    ["Show D-pad when the keyboard is closed", null],
    ["Hand", null],
    ["Size", "144 pt"],
    ["Fade when idle", "To 35% after 4 seconds"],
    ["Repeat when held", "After 0.4 s, 12 a second"],
  ]);
  const size = dpad.rows.find((r) => r.id === "size");
  expect(size.options.map((o) => [o.text, o.label, o.on])).toEqual([
    ["S", "Small, 132 points", false], ["M", "Medium, 144 points", true], ["L", "Large, 156 points", false],
  ]);
  expect(dpad.rows.find((r) => r.id === "hand").options.map((o) => [o.text, o.on])).toEqual([["Left", false], ["Right", true]]);
  // The preview: 112pt with a 46pt Enter at Medium, on the hand's side.
  expect(dpad.preview).toEqual({ side: "right", size: 112, ok: 46 });
  expect(keyboardPage({ hand: "left", size: "large" }).sections[1].preview).toEqual({ side: "left", size: 121, ok: 50 });
  // At an AX size, left alone: Large, 156.
  const ax = keyboardPage({ ax: true }).sections[1].rows.find((r) => r.id === "size");
  expect([ax.meta, ax.options.find((o) => o.on).value]).toEqual(["156 pt", "large"]);
  // No haptics (Q31): the footer says only when it hides.
  expect(dpad.foot).toBe("The pad hides while the keyboard is open, since the key row has the arrows.");
  expect(keyboardPage({ keys: 1 }).sections[0].rows[0].value).toBe("1 key");
});
