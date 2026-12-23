// Pins ui/src/mobileA11y.js: the iPhone's accessibility rules
// (design/iphone/accessibility.html; design/plans/iphone-redesign.md, A11Y1).
// Dynamic Type read from the measured `-apple-system-body` size, the root
// scale and the bars' cap (A, note 4), the terminal's start size (C, Q18),
// the html data-attributes, the D-pad's fade-off rule, and the target-size
// and label rules the e2e suites check against.
import { test, expect } from "bun:test";
import {
  SIZES, AX_SIZES, axSize, isAx, bodyPt, typeScale, rootScale, barScale, chromeScale, BAR_CAP, CHROME_CAP,
  termStartSize, a11yAttrs, fadeAllowed,
  MIN_TARGET, TARGETS, AX_TARGETS, hitOk, labelOk, rowLabel, spokenAgo, sectionLabel,
} from "../src/mobileA11y.js";

test("the content size categories, smallest first, with iOS's body sizes", () => {
  expect(SIZES.map((s) => [s.name, s.body])).toEqual([
    ["xSmall", 14], ["small", 15], ["medium", 16], ["large", 17], ["xLarge", 19], ["xxLarge", 21], ["xxxLarge", 23],
    ["AX1", 28], ["AX2", 33], ["AX3", 40], ["AX4", 47], ["AX5", 53],
  ]);
  expect(AX_SIZES).toEqual(["AX1", "AX2", "AX3", "AX4", "AX5"]);
});

test("the size is read from the measured body font: exact, rounded, or the nearest category", () => {
  expect(axSize(17)).toBe("large");
  expect(axSize(40)).toBe("AX3");
  expect(axSize(39.6)).toBe("AX3");
  expect(axSize(14)).toBe("xSmall");
  expect(axSize(12)).toBe("xSmall"); // below the scale: the smallest
  expect(axSize(60)).toBe("AX5"); // above it: the largest
  expect(axSize(25)).toBe("xxxLarge"); // 25 is nearer 23 than 28
  expect(axSize(26)).toBe("AX1");
  expect(axSize("33px")).toBe("AX2");
});

test("no measurement (a browser without Dynamic Type) is no size", () => {
  for (const v of [null, undefined, NaN, 0, -4, "", "auto"]) expect(axSize(v)).toBeNull();
});

test("only AX1–AX5 are accessibility sizes", () => {
  expect(["AX1", "AX2", "AX3", "AX4", "AX5"].every(isAx)).toBe(true);
  expect(["xSmall", "large", "xxxLarge", null, undefined, "ax3"].some(isAx)).toBe(false);
});

test("the root scale follows the body size against Large's 17pt; unknown is 100%", () => {
  expect(bodyPt("AX3")).toBe(40);
  expect(typeScale("large")).toBe(1);
  expect(typeScale(null)).toBe(1);
  expect(rootScale("large")).toBe(100);
  expect(rootScale(null)).toBe(100);
  expect(rootScale("AX3")).toBe(235.3); // 40 / 17
  expect(rootScale("xSmall")).toBe(82.4); // 14 / 17
  expect(rootScale("xxxLarge")).toBe(135.3);
});

test("the bars hold their size: they grow to a cap (A, note 4), the session chrome to a larger one (C, note 1)", () => {
  // The nav title is 17pt and caps at 19 (accessibility A's AX3 drawing).
  expect(BAR_CAP).toBeCloseTo(19 / 17, 5);
  expect(17 * barScale("AX3")).toBeCloseTo(19, 5);
  expect(barScale("AX5")).toBe(BAR_CAP);
  expect(barScale("large")).toBe(1);
  expect(barScale("xSmall")).toBe(1); // bars don't shrink below their drawn size
  expect(barScale(null)).toBe(1);
  // The session's title capsule: 15.5pt → 19 at AX3.
  expect(CHROME_CAP).toBeCloseTo(21 / 17, 5);
  expect(15.5 * chromeScale("AX3")).toBeCloseTo(19.1, 1);
  expect(chromeScale("xLarge")).toBeCloseTo(19 / 17, 5);
  expect(chromeScale("small")).toBe(1);
});

test("the terminal starts at 13pt, 19pt at an accessibility size (Q18, accessibility C)", () => {
  expect(termStartSize({ ax: false })).toBe(13);
  expect(termStartSize({})).toBe(13);
  expect(termStartSize()).toBe(13);
  expect(termStartSize({ ax: true })).toBe(19);
  expect(termStartSize({ ax: isAx(axSize(40)) })).toBe(19);
  expect(termStartSize({ ax: isAx(axSize(23)) })).toBe(13);
});

test("the html data-attributes: contrast from iOS or the media query, the AX name, VoiceOver", () => {
  expect(a11yAttrs({})).toEqual({ contrast: null, ax: null, vo: null });
  expect(a11yAttrs({ increaseContrast: true })).toMatchObject({ contrast: "more" });
  expect(a11yAttrs({ mediaContrast: true })).toMatchObject({ contrast: "more" });
  expect(a11yAttrs({ size: "AX3" })).toMatchObject({ ax: "AX3" });
  expect(a11yAttrs({ size: "xxxLarge" })).toMatchObject({ ax: null });
  expect(a11yAttrs({ voiceOver: true })).toMatchObject({ vo: "" });
  expect(a11yAttrs({ voiceOver: false, increaseContrast: false })).toEqual({ contrast: null, ax: null, vo: null });
});

test("the D-pad may fade only with VoiceOver, Increase Contrast and Reduce Transparency all off (session I)", () => {
  expect(fadeAllowed({})).toBe(true);
  expect(fadeAllowed({ voiceOver: true })).toBe(false);
  expect(fadeAllowed({ increaseContrast: true })).toBe(false);
  expect(fadeAllowed({ reduceTransparency: true })).toBe(false);
  // Reduce Motion leaves the fade alone: it's a cross-fade.
  expect(fadeAllowed({ reduceMotion: true })).toBe(true);
});

test("targets: 44pt the minimum, the checklist's sizes, 58pt and 52pt at AX (C, note 3)", () => {
  expect(MIN_TARGET).toBe(44);
  expect(TARGETS).toMatchObject({
    toolbar: 44, primary: 50, tabBar: 62, search: 62, accessory: 52, row: 60, pager: 48, hunkHead: 44,
    menuRow: 46, key: 48, serverChip: 44, segmented: 44,
  });
  expect(Object.values(TARGETS).every((n) => n >= MIN_TARGET)).toBe(true);
  expect(AX_TARGETS).toEqual({ sessionBar: 58, keyboard: 58, navButton: 52, titleCapsule: 58 });
  expect(hitOk({ width: 44, height: 44 })).toBe(true);
  expect(hitOk({ width: 43.5, height: 60 })).toBe(false);
  expect(hitOk({ width: 30, height: 30 }, { width: 44, height: 44 })).toBe(true); // drawn small, slop to 44
  expect(hitOk(null)).toBe(false);
});

test("labels: a control's name is words, not a glyph, and doesn't say its own role", () => {
  expect(labelOk("Filter by server")).toBe(true);
  expect(labelOk("")).toBe(false);
  expect(labelOk("  ")).toBe(false);
  expect(labelOk(null)).toBe(false);
  expect(labelOk("⋯")).toBe(false);
  expect(labelOk("←")).toBe(false);
  expect(labelOk("Back button")).toBe(false);
});

test("a row is one label in a fixed order: who, the state in words, what it's asking, when (H)", () => {
  expect(rowLabel({ agent: "claude", project: "term.hut", word: "Waiting on you", asking: "Allow edit to src/lib.rs?", minutes: 2 }))
    .toBe("claude, term.hut, Waiting on you: Allow edit to src/lib.rs? 2 minutes ago.");
  expect(rowLabel({ agent: "claude", project: "conch-server", word: "Waiting on you", asking: "Run cargo test -p hut-proto? y or n", minutes: 6 }))
    .toBe("claude, conch-server, Waiting on you: Run cargo test -p hut-proto? y or n. 6 minutes ago.");
  expect(rowLabel({ agent: "codex", project: "vtparse", word: "Working", asking: "Rewriting Parser advance as a table-driven state machine", minutes: 12 }))
    .toBe("codex, vtparse, Working: Rewriting Parser advance as a table-driven state machine. 12 minutes ago.");
  expect(rowLabel({ agent: "claude", project: "api", word: "Done" })).toBe("claude, api, Done.");
  expect(spokenAgo(0)).toBe("just now");
  expect(spokenAgo(1)).toBe("1 minute ago");
  expect(spokenAgo(90)).toBe("1 hour ago");
  expect(spokenAgo(180)).toBe("3 hours ago");
  expect(sectionLabel("Waiting on you", 2)).toBe("Waiting on you, 2");
});
